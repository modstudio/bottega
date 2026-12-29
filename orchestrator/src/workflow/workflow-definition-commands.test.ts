import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { withRequestedSpace } from '../../../shared/command-space.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import {
  createMemoryRecordApiClient,
  installRecordApiClient,
} from '../../test/fixtures/record-api.ts'
import { db } from '../database/db.ts'
import { rememberProjectSpace } from '../project-space-cache.ts'
import { applyWorkflowCatalogueRow } from '../record/record-cache-workflow.fixture.ts'
import { requiredHostedCommandSpace } from '../record/record-command-space.ts'
import { forkCatalogueCommand } from './workflow-catalogue-commands.ts'
import { setWorkflowCommand } from './workflow-commands.ts'
import { listWorkflowCommand } from './workflow-definition-commands.ts'
import { registerCurrentWorkflowProject } from './workflow-store.fixture.ts'

test('a local-only workflow write needs no space and makes no hosted call', async () => {
  let whoamiCalls = 0
  installRecordApiClient({
    ...createMemoryRecordApiClient(),
    async whoami() {
      whoamiCalls += 1
      throw new Error('local workflow destination reached the hosted record')
    },
  })
  try {
    expect(await requiredHostedCommandSpace('workflow set')).toBe('')
    expect(whoamiCalls).toBe(0)
  } finally {
    installRecordApiClient(null)
  }
})

test('workflow set refuses a missing owner before any hosted call', async () => {
  const root = mkdtempSync(join(tmpdir(), 'workflow-owner-edge-'))
  const file = join(root, 'workflow.json')
  writeFileSync(
    file,
    JSON.stringify({ title: 'Fixture', description: 'Fixture', arguments: [], modes: [] }),
  )
  let hostedCalls = 0
  process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
  installRecordApiClient({
    ...createMemoryRecordApiClient(),
    async whoami() {
      hostedCalls += 1
      throw new Error('workflow owner refusal reached the hosted record')
    },
  })
  try {
    await expect(
      setWorkflowCommand(['workflow', 'set', 'fixture', '--file', file], () => {}),
    ).rejects.toThrow('workflow set writes to a record space and names none; pass --space <slug>')
    expect(hostedCalls).toBe(0)
  } finally {
    delete process.env.BOTTEGA_RECORD_API_URL
    installRecordApiClient(null)
    rmSync(root, { recursive: true, force: true })
  }
})

test('workflow list reads an uncached member space live and refuses a failed live read', async () => {
  const client = createMemoryRecordApiClient()
  const active = newRecordId()
  const other = newRecordId()
  const owner = newRecordId()
  const at = '2026-10-18T12:00:00.000Z'
  const output: unknown[] = []
  let failure = false
  installRecordApiClient({
    ...client,
    whoami: async () => ({
      ...(await client.whoami()),
      activeSpaceId: active,
      memberships: [
        { space_id: active, slug: 'active', permission: 'write' },
        { space_id: other, slug: 'other', permission: 'write' },
      ],
    }),
    async listWorkflowCatalogue(table, _query, destination) {
      expect(destination?.destinationSpaceId).toBe(other)
      if (failure) throw new Error('record unreachable')
      const items =
        table === 'workflow'
          ? [
              {
                id: owner,
                spaceId: other,
                slug: 'live-flow',
                generation: 1,
                createdAt: at,
                updatedAt: at,
              },
            ]
          : table === 'workflow_version'
            ? [
                {
                  id: newRecordId(),
                  spaceId: other,
                  ownerId: owner,
                  n: 1,
                  status: 'production',
                  definition: JSON.stringify({
                    title: 'Live flow',
                    description: '',
                    arguments: [],
                    modes: [],
                  }),
                  author: 'test',
                  reason: 'fixture',
                  createdAt: at,
                  promotedAt: at,
                  retiredAt: null,
                  updatedAt: at,
                },
              ]
            : []
      return { items, nextCursor: null }
    },
  })
  const read = () =>
    withRequestedSpace('other', () =>
      listWorkflowCommand((value) => output.push(value), { cwd: tmpdir() }),
    )
  try {
    const local = db()
    const before = local.serialize()
    await read()
    expect(output).toEqual([
      [{ slug: 'live-flow', title: 'Live flow', production_n: 1, draft_n: null }],
    ])
    expect(local.serialize()).toEqual(before)
    failure = true
    await expect(read()).rejects.toThrow(
      'could not read the workflow catalogue in space other: record unreachable',
    )
    expect(output).toHaveLength(1)
    expect(local.serialize()).toEqual(before)
  } finally {
    installRecordApiClient(null)
  }
})

test('catalogue fork uses the typed space as both source and destination', async () => {
  const client = createMemoryRecordApiClient()
  const active = newRecordId()
  const other = newRecordId()
  const at = '2026-10-18T12:00:00.000Z'
  const local = db()
  registerCurrentWorkflowProject('fork-project')
  rememberProjectSpace(local, 'fork-project', active)
  const projectCatalogue = {
    id: newRecordId(),
    spaceId: active,
    slug: 'shared',
    generation: 1,
    createdAt: at,
    updatedAt: at,
  }
  const otherCatalogue = { ...projectCatalogue, id: newRecordId(), spaceId: other }
  const source = (owner: typeof projectCatalogue, title: string) => ({
    id: newRecordId(),
    spaceId: owner.spaceId,
    ownerId: owner.id,
    n: 1,
    status: 'production',
    definition: JSON.stringify({ steps: [], sequences: [], title }),
    author: 'test',
    reason: 'fixture',
    createdAt: at,
    promotedAt: at,
    retiredAt: null,
    updatedAt: at,
  })
  const localVersion = source(projectCatalogue, 'Active definition')
  const remoteVersion = source(otherCatalogue, 'Other definition')
  applyWorkflowCatalogueRow(local, 'step_catalogue', projectCatalogue)
  applyWorkflowCatalogueRow(local, 'step_catalogue_version', localVersion)
  process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
  installRecordApiClient({
    ...client,
    whoami: async () => ({
      ...(await client.whoami()),
      activeSpaceId: active,
      memberships: [
        { space_id: active, slug: 'active', permission: 'write' },
        { space_id: other, slug: 'other', permission: 'write' },
      ],
    }),
    async draftWorkflow(input, destination) {
      expect(input).toMatchObject({ event: 'fork', from: 1 })
      expect(destination.destinationSpaceId).toBe(other)
      return {
        identity: otherCatalogue,
        versions: [
          { ...remoteVersion, id: newRecordId(), n: 2, status: 'draft', promotedAt: null },
        ],
        events: [],
      }
    },
  })
  const output: unknown[] = []
  try {
    await withRequestedSpace('other', () =>
      forkCatalogueCommand(
        ['catalogue', 'fork', '--from', '1', '--reason', 'fixture'],
        (row) => output.push(row),
        { cwd: process.cwd() },
      ),
    )
    expect(output).toMatchObject([{ n: 2, space_id: other }])
    expect(
      local
        .query('SELECT definition FROM step_catalogue_version WHERE space_id=? AND n=2')
        .get(other),
    ).toEqual({ definition: remoteVersion.definition })
    expect(
      local.query('SELECT n,definition FROM step_catalogue_version WHERE space_id=?').all(active),
    ).toEqual([{ n: 1, definition: localVersion.definition }])
  } finally {
    delete process.env.BOTTEGA_RECORD_API_URL
    installRecordApiClient(null)
  }
})
