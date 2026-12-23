import { afterEach, expect, test } from 'bun:test'
import { tmpdir } from 'node:os'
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
import { listContextHolders } from './context-item-store.ts'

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
