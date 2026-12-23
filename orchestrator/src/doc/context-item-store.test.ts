import { afterEach, expect, test } from 'bun:test'
import { tmpdir } from 'node:os'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { contextItemHolderGroup } from '../../../shared/context-item-vocabulary.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import {
  createMemoryRecordApiClient,
  installRecordApiClient,
} from '../../test/fixtures/record-api.ts'
import { db } from '../database/db.ts'
import { upsertProject } from '../project/projects.ts'
import { rememberHostedRecord } from '../record/install-binding-write.ts'
import type { RecordContextItem } from '../record/record-context-items.ts'
import {
  contextItemReadFailure,
  contextItemReadSource,
  getContextItem,
  listContextHolders,
  listContextItems,
} from './context-item-store.ts'

afterEach(() => installRecordApiClient(null))

test('context-item reads select the install authority without fallback', () => {
  expect(contextItemReadSource({ verdict: 'local-authoritative' })).toBe('local')
  expect(contextItemReadSource({ verdict: 'hosted' })).toBe('hosted')
  expect(() =>
    contextItemReadSource({
      verdict: 'refused',
      refusal: 'record binding is unresolved',
      boundOrigin: null,
      resolvedOrigin: 'https://record.example.test',
    }),
  ).toThrow('record binding is unresolved')
})

test('an unreachable hosted context-item read refuses with a remedy', () => {
  expect(() => contextItemReadFailure(new Error('record API 404'))).toThrow('record API 404')
  expect(() => contextItemReadFailure(new Error('record API 404'))).toThrow(
    `remedy: run \`${PLATFORM_SLUG} record doctor\``,
  )
})

test('failing hosted readers refuse through the store seam without a local fallback', async () => {
  const priorUrl = process.env.BOTTEGA_RECORD_API_URL
  const holderId = `local-fallback-${crypto.randomUUID()}`
  const holder = `session:${holderId}`
  try {
    process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
    rememberHostedRecord(db())
    db()
      .query(
        `INSERT INTO context_item
         (record_id,holder_kind,holder_id,slug,kind,body,source,created_at,updated_at)
         VALUES (?, 'session', ?, 'local-only', 'fact', 'stale', 'test', ?, ?)`,
      )
      .run(crypto.randomUUID(), holderId, new Date().toISOString(), new Date().toISOString())
    const reject = async () => {
      throw new Error('record API 503')
    }
    installRecordApiClient({
      ...createMemoryRecordApiClient(),
      whoami: async () => ({
        user: { id: 'user-a' },
        activeSpaceId: 'personal-space',
        personalSpaceId: 'personal-space',
        memberships: [{ space_id: 'personal-space', slug: 'personal', permission: 'write' }],
      }),
      listContextItems: reject,
      getContextItem: reject,
      listContextHolders: reject,
    })

    for (const read of [
      () => listContextItems(holder),
      () => getContextItem(holder, 'local-only'),
      () => listContextHolders('session'),
    ]) {
      await expect(read()).rejects.toThrow('record API 503')
      await expect(read()).rejects.toThrow(`remedy: run \`${PLATFORM_SLUG} record doctor\``)
    }
  } finally {
    db().query("DELETE FROM context_item WHERE holder_kind='session' AND holder_id=?").run(holderId)
    if (priorUrl === undefined) delete process.env.BOTTEGA_RECORD_API_URL
    else process.env.BOTTEGA_RECORD_API_URL = priorUrl
  }
})

test('hook holder batches make one hosted context-item call', async () => {
  const priorUrl = process.env.BOTTEGA_RECORD_API_URL
  let calls = 0
  try {
    process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
    rememberHostedRecord(db())
    installRecordApiClient({
      ...createMemoryRecordApiClient(),
      whoami: async () => ({
        user: { id: 'user-a' },
        activeSpaceId: 'personal-space',
        personalSpaceId: 'personal-space',
        memberships: [{ space_id: 'personal-space', slug: 'personal', permission: 'write' }],
      }),
      listContextItems: async () => {
        calls++
        return []
      },
    })
    await listContextItems(['session:one', 'session:two', 'session:three'])
    expect(calls).toBe(1)
  } finally {
    if (priorUrl === undefined) delete process.env.BOTTEGA_RECORD_API_URL
    else process.env.BOTTEGA_RECORD_API_URL = priorUrl
  }
})

const startingCwd = process.cwd()
const priorUrl = process.env.BOTTEGA_RECORD_API_URL

afterEach(() => {
  process.chdir(startingCwd)
  installRecordApiClient(null)
  if (priorUrl === undefined) delete process.env.BOTTEGA_RECORD_API_URL
  else process.env.BOTTEGA_RECORD_API_URL = priorUrl
})

function item(holder: string): RecordContextItem {
  const at = '2026-12-01T00:00:00.000Z'
  return {
    recordId: newRecordId(),
    holder,
    id: 'fact',
    kind: 'fact',
    body: 'A fact.',
    source: 'test',
    questionNumber: null,
    target: null,
    revision: at,
    createdAt: at,
    updatedAt: at,
  }
}

function hostedSpaces(held: Record<string, string>, unreadable?: string) {
  process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
  rememberHostedRecord(db())
  // The first project sits at the starting directory, so a cwd-derived listing reads only it.
  for (const [space, path] of [
    ['space-a', startingCwd],
    ['space-b', `/w/${newRecordId()}`],
  ] as const)
    upsertProject({
      recordId: newRecordId(),
      name: `catalogue-${space}`,
      path,
      settings: { space },
    })
  installRecordApiClient({
    ...createMemoryRecordApiClient(),
    whoami: async () => ({
      user: { id: 'user-a' },
      activeSpaceId: 'personal-space',
      personalSpaceId: 'personal-space',
      memberships: ['space-a', 'space-b', 'personal-space'].map((space) => ({
        space_id: space,
        slug: space,
        permission: 'write',
      })),
    }),
    listContextHolders: async (_kind, destination) => {
      const space = 'destinationSpaceId' in destination ? destination.destinationSpaceId : ''
      if (space === unreadable) throw new Error('record API 503')
      const holder = held[space!]
      return holder ? [contextItemHolderGroup(holder, [item(holder)])] : []
    },
  })
}

test("the holder listing covers every project's space from any working directory", async () => {
  hostedSpaces({ 'space-a': 'task:a', 'space-b': 'task:b' })
  for (const cwd of [startingCwd, tmpdir()]) {
    process.chdir(cwd)
    expect((await listContextHolders('task')).map((group) => group.holder)).toEqual([
      'task:a',
      'task:b',
    ])
  }
})

test('the session listing includes the personal space', async () => {
  hostedSpaces({ 'personal-space': 'session:loose' })
  expect((await listContextHolders('session')).map((group) => group.holder)).toEqual([
    'session:loose',
  ])
})

test('one unreadable space fails the listing and names it', async () => {
  hostedSpaces({ 'space-a': 'task:a' }, 'space-b')
  await expect(listContextHolders('task')).rejects.toThrow(
    'project catalogue-space-b: record API 503',
  )
})

test('a project declaring no record space is left out instead of failing the listing', async () => {
  hostedSpaces({ 'space-a': 'task:a' })
  upsertProject({
    recordId: newRecordId(),
    name: 'catalogue-undeclared',
    path: `/w/${newRecordId()}`,
    settings: {},
  })
  expect((await listContextHolders('task')).map((group) => group.holder)).toEqual(['task:a'])
})

test('a declared space this login has not joined fails the listing', async () => {
  hostedSpaces({ 'space-a': 'task:a' })
  upsertProject({
    recordId: newRecordId(),
    name: 'catalogue-unjoined',
    path: `/w/${newRecordId()}`,
    settings: { space: 'space-unjoined' },
  })
  await expect(listContextHolders('task')).rejects.toThrow('project catalogue-unjoined: ')
})
