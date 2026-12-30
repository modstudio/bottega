import { afterEach, expect, test } from 'bun:test'
import { newRecordId } from '../../../shared/record/schema.ts'
import { withDocsMcpClient } from '../../test/fixtures/docs-mcp-client.ts'
import {
  createMemoryRecordApiClient,
  installRecordApiClient,
} from '../../test/fixtures/record-api.ts'
import { db } from '../database/db.ts'
import { rememberActiveRecordSpace } from '../project-space.ts'
import {
  addDoctrineRule,
  addSkip,
  removeLedgerRef,
  resolveLedgerRef,
  retireDoctrineRule,
  setBaselineForProjects,
  setLedgerRef,
} from './porting.ts'

const space = '01990000-0000-7000-8000-000000000333'
const activeSpace = '01990000-0000-7000-8000-000000000444'
const at = '2026-10-18T12:00:00.000Z'
const whoami = async () => ({
  user: { id: newRecordId() },
  activeSpaceId: activeSpace,
  personalSpaceId: activeSpace,
  memberships: [{ space_id: space, slug: 'doctrine-space', permission: 'write' }],
})

afterEach(() => {
  delete process.env.BOTTEGA_RECORD_API_URL
  installRecordApiClient(createMemoryRecordApiClient())
})

test('hosted port failure is inert and success adopts the hosted identity', async () => {
  process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
  installRecordApiClient({
    ...createMemoryRecordApiClient(),
    whoami,
    async writePort() {
      throw new Error('hosted doctrine failed')
    },
  })
  await expect(addDoctrineRule(991, 'Hosted', 'Hosted body.', space, at)).rejects.toThrow(
    'hosted doctrine failed',
  )
  expect(db().query('SELECT 1 FROM port_doctrine WHERE number=991').get()).toBeNull()

  const id = newRecordId()
  installRecordApiClient({
    ...createMemoryRecordApiClient(),
    whoami,
    async writePort() {
      return {
        doctrine: {
          id,
          spaceId: space,
          number: 991,
          title: 'Hosted',
          body: 'Hosted body.',
          createdAt: at,
          retiredAt: null,
          version: 1,
          updatedAt: at,
        },
      }
    },
  })
  await addDoctrineRule(991, 'Hosted', 'Hosted body.', space, at)
  expect(
    db().query('SELECT record_id FROM port_doctrine WHERE space_id=? AND number=991').get(space),
  ).toEqual({ record_id: id })
})

test('project-less doctrine writes require and use an explicit space', async () => {
  process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
  const calls: string[] = []
  installRecordApiClient({
    ...createMemoryRecordApiClient(),
    whoami,
    async writePort(input, destination) {
      if (input.action !== 'add_doctrine' && input.action !== 'retire_doctrine')
        throw new Error('unexpected port write')
      calls.push(destination.destinationSpaceId)
      return {
        doctrine: {
          id: newRecordId(),
          spaceId: space,
          number: input.number,
          title: 'Explicit',
          body: 'Explicit body.',
          createdAt: at,
          retiredAt: input.action === 'retire_doctrine' ? input.retiredAt : null,
          version: input.action === 'retire_doctrine' ? 2 : 1,
          updatedAt: at,
        },
      }
    },
  })

  await expect(addDoctrineRule(993, 'Explicit', 'Explicit body.', undefined, at)).rejects.toThrow(
    'port doctrine add writes to a record space and names none; pass --space <slug>',
  )
  expect(await addDoctrineRule(993, 'Explicit', 'Explicit body.', space, at)).toMatchObject({
    number: 993,
    title: 'Explicit',
  })
  await expect(retireDoctrineRule(993, undefined, at)).rejects.toThrow(
    'port doctrine retire writes to a record space and names none; pass --space <slug>',
  )
  expect(await retireDoctrineRule(993, space, at)).toBe(true)
  expect(calls).toEqual([space, space])
  const saved = db()
    .query<{ record_id: string }, [string]>(
      'SELECT record_id FROM port_doctrine WHERE space_id=? AND number=993',
    )
    .get(space)!
  const client = createMemoryRecordApiClient()
  const destinations: unknown[] = []
  installRecordApiClient({
    ...client,
    whoami,
    async listPortCatalogue(_table, _query, destination) {
      destinations.push(destination?.destinationSpaceId)
      return {
        items: [
          {
            id: saved.record_id,
            spaceId: space,
            number: 993,
            title: 'Explicit',
            body: 'Explicit body.',
            createdAt: at,
            retiredAt: null,
            version: 2,
            updatedAt: at,
          },
        ],
        nextCursor: null,
      }
    },
    async writePort(input, destination) {
      destinations.push(destination.destinationSpaceId)
      if (input.action !== 'add_doctrine' && input.action !== 'retire_doctrine')
        throw new Error('unexpected write')
      return {
        doctrine: {
          id: input.number === 993 ? saved.record_id : newRecordId(),
          number: input.number,
          spaceId: space,
          title: 'Explicit',
          body: 'Explicit body.',
          createdAt: at,
          retiredAt: input.action === 'retire_doctrine' ? input.retiredAt : null,
          version: input.action === 'retire_doctrine' ? 3 : 1,
          updatedAt: at,
        },
      }
    },
  })
  rememberActiveRecordSpace(db(), activeSpace)
  await withDocsMcpClient(async (mcp) => {
    for (const [name, args] of [
      ['list_port_doctrine', {}],
      ['add_port_doctrine_rule', { number: 994, title: 'Explicit', body: 'Explicit body.' }],
      ['retire_port_doctrine_rule', { number: 993 }],
    ] as const) {
      const result = await mcp.callTool({ name, arguments: { ...args, space: 'doctrine-space' } })
      expect(result.isError, JSON.stringify(result.content)).not.toBe(true)
    }
    expect(destinations).toEqual([space, space, space, space])
  })
})

test('every hosted port writer refuses a worker before calling the record', () => {
  process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
  const priorRunId = process.env.BOTTEGA_RUN_ID
  process.env.BOTTEGA_RUN_ID = 'port-writer-worker'
  let calls = 0
  installRecordApiClient({
    ...createMemoryRecordApiClient(),
    whoami,
    async writePort() {
      calls++
      throw new Error('writePort must not be called')
    },
  })
  const source = newRecordId()
  const target = newRecordId()
  const writers = [
    () => setBaselineForProjects(source, target, null),
    () => addSkip('01990000-0000-7000-8000-000000999999', 'candidate', 'reason'),
    () =>
      setLedgerRef({
        taskKey: 'DEV-1',
        targetProjectId: target,
        note: 'note',
        sources: [{ source_project_record_id: source, commits: [], paths: [], note: 'source' }],
      }),
    () => resolveLedgerRef(target, 'DEV-1'),
    () => removeLedgerRef(target, 'DEV-1'),
    () => addDoctrineRule(992, 'Worker', 'Worker body.', undefined, at),
    () => retireDoctrineRule(992, undefined, at),
  ]
  try {
    for (const write of writers) {
      expect(write).toThrow('refusing port store write from an orchestrator worker run')
    }
    expect(calls).toBe(0)
  } finally {
    if (priorRunId === undefined) delete process.env.BOTTEGA_RUN_ID
    else process.env.BOTTEGA_RUN_ID = priorRunId
  }
})
