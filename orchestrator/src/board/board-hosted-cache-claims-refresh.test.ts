import { beforeEach, expect, test } from 'bun:test'
import { newRecordId } from '../../../shared/record/schema.ts'
import { createMemoryRecordApiClient } from '../../test/fixtures/record-api.ts'
import { db } from '../database/db.ts'
import { fixtureProjectRecordId } from '../database/test-database.fixture.ts'
import type { HostedBoardChange, HostedBoardMessage } from '../record/record-board-contract.ts'
import {
  BOARD_REFRESH_OUTCOME_KEY,
  hostedBoardVerificationWarning,
  refreshHostedBoard,
} from './board-hosted-cache.ts'
import { BOARD_HOSTED_ADOPTED_KEY } from './board-mode.ts'

const userId = '01990000-0000-7000-8000-000000000001'

function taskChange(): HostedBoardChange {
  const message: HostedBoardMessage = {
    id: newRecordId(),
    kind: 'notice',
    threadRootId: null,
    title: 'Hosted task notice',
    body: 'Task claim presence is read separately.',
    audience: 'task:DEV-2641',
    origin: {
      kind: 'architect',
      session: 'author',
      harness: 'claude',
      project: 'cache-project',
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
    scopeProjectIds: [fixtureProjectRecordId(db())],
    recipientUserIds: [],
    claimId: null,
    authorUserId: userId,
    authorSession: 'author',
    ackRequired: false,
    ackDeadline: null,
  }
  return { message, tags: [], receipts: [] }
}

beforeEach(() => {
  db().query('DELETE FROM hosted_board_receipt_cache').run()
  db().query('DELETE FROM hosted_board_message_tag_cache').run()
  db().query('DELETE FROM hosted_board_message_cache').run()
  db().query("DELETE FROM schema_meta WHERE key LIKE 'board_hosted_%'").run()
  db().query('INSERT INTO schema_meta(key,value) VALUES (?,?)').run(BOARD_HOSTED_ADOPTED_KEY, '1')
})

test('an opted-in claim failure is separate from a successful message refresh', async () => {
  const change = taskChange()
  const client = {
    ...createMemoryRecordApiClient(),
    listBoardChanges: async () => ({
      userId,
      items: [change],
      highestRevision: change.message.revision,
    }),
    listBoardClaims: async (): Promise<never> => {
      throw new Error('claims unavailable')
    },
  }
  await refreshHostedBoard({ budgetMs: 1_000, env: { BOTTEGA_RECORD_API_URL: 'x' }, client })

  expect(
    await refreshHostedBoard({
      budgetMs: 1_000,
      env: { BOTTEGA_RECORD_API_URL: 'x' },
      client,
      claims: true,
    }),
  ).toMatchObject({ status: 'success', applied: 1, claimsError: 'claims unavailable' })
  expect(
    db().query('SELECT value FROM schema_meta WHERE key=?').get(BOARD_REFRESH_OUTCOME_KEY),
  ).toEqual({ value: 'success' })
  expect(hostedBoardVerificationWarning()).toBeNull()
})

test('a refresh without the claims flag makes no claims call', async () => {
  let claimCalls = 0
  const change = taskChange()
  const client = {
    ...createMemoryRecordApiClient(),
    listBoardChanges: async () => ({
      userId,
      items: [change],
      highestRevision: change.message.revision,
    }),
    listBoardClaims: async () => {
      claimCalls += 1
      return { claims: [], nextCursor: null }
    },
  }

  expect(
    await refreshHostedBoard({ budgetMs: 1_000, env: { BOTTEGA_RECORD_API_URL: 'x' }, client }),
  ).toMatchObject({ status: 'success', applied: 1 })
  expect(claimCalls).toBe(0)
})
