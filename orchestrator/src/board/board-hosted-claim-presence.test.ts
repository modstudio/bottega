import { expect, test } from 'bun:test'
import { newRecordId } from '../../../shared/record/schema.ts'
import { createMemoryRecordApiClient } from '../../test/fixtures/record-api.ts'
import { db } from '../database/db.ts'
import { listAllBoardClaims } from '../record/record-api-client-board-claims.ts'
import type { HostedBoardClaim, HostedBoardMessage } from '../record/record-board-contract.ts'
import { hostedPresenceFacts, prefetchHostedTaskClaims } from './board-hosted-claim-presence.ts'
import { OPERATOR_READER } from './board-policy.ts'

const PROJECT_ID = '01990000-0000-7000-8000-000000000010'
const PROJECT_NAME = 'claim-presence-project'

const message = (audience: string): HostedBoardMessage => {
  return {
    id: newRecordId(),
    kind: 'notice',
    threadRootId: null,
    title: 'Claim presence',
    body: 'Scoped claim message.',
    audience,
    origin: {
      kind: 'architect',
      session: 'author',
      harness: 'claude',
      project: PROJECT_NAME,
      projectStored: true,
      runId: null,
    },
    senderTags: [],
    createdAt: '2026-10-05T12:00:00.000Z',
    expiresAt: '2027-10-05T12:00:00.000Z',
    withdrawnAt: null,
    state: 'open',
    acceptedReplyId: null,
    acceptedBy: null,
    acceptedAt: null,
    noteId: null,
    notePendingError: null,
    revision: '1',
    scopeProjectIds: [PROJECT_ID],
    recipientUserIds: [],
    claimId: null,
    authorUserId: newRecordId(),
    authorSession: 'author',
    ackRequired: false,
    ackDeadline: null,
  }
}

const claim = (value: string): HostedBoardClaim => ({
  id: newRecordId(),
  project: PROJECT_NAME,
  subject: { kind: 'task', value },
  holder: newRecordId(),
  holderSession: 'holder',
  note: null,
  runId: null,
  takenAt: '2026-10-05T11:00:00.000Z',
  renewedAt: '2026-10-05T11:00:00.000Z',
  lapsesAt: '2027-10-05T11:00:00.000Z',
  live: true,
  closedAt: null,
  closeReason: null,
  previousClaimIds: [],
  supersededByClaimId: null,
})

test('the claim client helper reads every page exactly once', async () => {
  const pages = [[claim('DEV-1')], [claim('DEV-2')]]
  const after: Array<string | undefined> = []
  const client = {
    ...createMemoryRecordApiClient(),
    listBoardClaims: async (
      _project: string,
      _id?: string | null,
      options?: { after?: string },
    ) => {
      after.push(options?.after)
      const index = options?.after ? 1 : 0
      return { claims: pages[index]!, nextCursor: index === 0 ? 'next' : null }
    },
  }
  expect(await listAllBoardClaims(client, PROJECT_NAME, PROJECT_ID)).toEqual(pages.flat())
  expect(after).toEqual([undefined, 'next'])
})

test('claim presence prefetch skips ordinary batches and makes one scoped call for many tasks', async () => {
  db()
    .query('INSERT INTO project(record_id,name,path,settings) VALUES (?,?,?,?)')
    .run(PROJECT_ID, PROJECT_NAME, '/tmp/claim-presence-project', '{}')
  let calls = 0
  const client = {
    ...createMemoryRecordApiClient(),
    listBoardClaims: async () => {
      calls += 1
      return { claims: [claim('DEV-1'), claim('DEV-2')], nextCursor: null }
    },
  }
  const ordinary = message('architects')
  expect(
    await prefetchHostedTaskClaims({
      messages: [ordinary],
      database: db(),
      client,
      deadline: Date.now() + 1_000,
    }),
  ).toEqual([])
  expect(calls).toBe(0)

  const claims = await prefetchHostedTaskClaims({
    messages: [message('task:DEV-1'), message('task:DEV-2')],
    database: db(),
    client,
    deadline: Date.now() + 1_000,
  })
  expect(claims.map((row) => row.subject.value)).toEqual(['DEV-1', 'DEV-2'])
  expect(calls).toBe(1)
})

test('claim presence prefetch ignores reply audiences in a mixed task batch', async () => {
  db()
    .query('INSERT INTO project(record_id,name,path,settings) VALUES (?,?,?,?)')
    .run(PROJECT_ID, PROJECT_NAME, '/tmp/claim-presence-project', '{}')
  const subjectBatches: string[][] = []
  const hostedClaim = claim('DEV-1')
  const client = {
    ...createMemoryRecordApiClient(),
    listBoardClaims: async (
      _project: string,
      _id?: string | null,
      options?: { subjectValues?: string[] },
    ) => {
      subjectBatches.push(options?.subjectValues ?? [])
      return { claims: [hostedClaim], nextCursor: null }
    },
  }
  const reply = {
    ...message('participants'),
    kind: 'reply',
    threadRootId: newRecordId(),
  }

  const claims = await prefetchHostedTaskClaims({
    messages: [message('task:DEV-1'), reply],
    database: db(),
    client,
    deadline: Date.now() + 1_000,
  })

  expect(subjectBatches).toEqual([['DEV-1']])
  expect(
    hostedPresenceFacts(claims, Date.parse('2026-10-05T12:00:00Z'), [], 'test-machine').find(
      (fact) => fact.reader === 'holder',
    )?.taskKeys,
  ).toEqual(new Set(['DEV-1']))
})

test('claim presence prefetch chunks a project scope at the server subject-value limit', async () => {
  db()
    .query('INSERT INTO project(record_id,name,path,settings) VALUES (?,?,?,?)')
    .run(PROJECT_ID, PROJECT_NAME, '/tmp/claim-presence-project', '{}')
  const subjectBatches: string[][] = []
  const client = {
    ...createMemoryRecordApiClient(),
    listBoardClaims: async (
      _project: string,
      _id?: string | null,
      options?: { subjectValues?: string[] },
    ) => {
      const values = options?.subjectValues ?? []
      subjectBatches.push(values)
      return { claims: values.map(claim), nextCursor: null }
    },
  }
  const tasks = Array.from({ length: 101 }, (_, index) => `DEV-${index + 1}`)

  const claims = await prefetchHostedTaskClaims({
    messages: tasks.map((task) => message(`task:${task}`)),
    database: db(),
    client,
    deadline: Date.now() + 1_000,
  })

  expect(subjectBatches).toHaveLength(2)
  expect(subjectBatches.every((values) => values.length <= 100)).toBe(true)
  expect(new Set(claims.map((row) => row.subject.value))).toEqual(new Set(tasks))
})

test('hosted claim presence includes only claims live at the read clock', () => {
  const live = claim('DEV-LIVE')
  const expired = { ...claim('DEV-EXPIRED'), lapsesAt: '2026-10-05T11:59:59.999Z' }
  const operator = { ...claim('DEV-OPERATOR'), holderSession: null }
  const facts = hostedPresenceFacts(
    [live, expired, operator],
    Date.parse('2026-10-05T12:00:00Z'),
    [],
    'test-machine',
  )
  expect(facts.find((fact) => fact.reader === 'holder')?.taskKeys).toEqual(new Set(['DEV-LIVE']))
  expect(facts).toContainEqual({
    reader: OPERATOR_READER,
    readerRunRecordId: null,
    role: 'operator',
    project: '',
    machine: 'test-machine',
    live: true,
    taskKeys: new Set(['DEV-OPERATOR']),
    taskAudienceOnly: true,
  })
})
