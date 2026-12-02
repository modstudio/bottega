import { expect, test } from 'bun:test'
import { newRecordId } from '../../../shared/record-id.ts'
import { db } from '../database/db.ts'
import type { HostedBoardClaim, HostedBoardMessage } from '../record/record-board-contract.ts'
import { cachedMessageAddressed } from './board-hosted-cache.ts'
import { BOARD_HOSTED_ADOPTED_KEY } from './board-mode.ts'
import { presenceFacts } from './board-store.ts'

test('a local install still derives task presence from its board claim', () => {
  const database = db()
  const clock = Date.parse('2026-10-05T12:02:00.000Z')
  database
    .query(
      `INSERT INTO board_claim
       (record_id,project,subject_kind,subject_value,holder_kind,holder_session,duration_ms,taken_at,renewed_at,lapses_at)
       VALUES (?,'claim-routing-project','task','DEV-LOCAL','architect','local-holder',60000,?,?,?)`,
    )
    .run(
      newRecordId(),
      '2026-10-05T11:00:00.000Z',
      '2026-10-05T11:00:00.000Z',
      '2027-10-05T11:00:00.000Z',
    )

  expect(presenceFacts(database, clock)).toContainEqual(
    expect.objectContaining({
      reader: 'local-holder',
      taskKeys: new Set(['DEV-LOCAL']),
      taskAudienceOnly: true,
    }),
  )
})

test('hosted task routing ignores a stale local claim and addresses the hosted holder', async () => {
  const database = db()
  const clock = Date.parse('2026-10-05T12:02:00.000Z')
  const projectId = newRecordId()
  database
    .query('INSERT INTO project(record_id,name,path,settings) VALUES (?,?,?,?)')
    .run(projectId, 'claim-routing-project', '/tmp/claim-routing-project', '{}')
  database
    .query('INSERT INTO schema_meta(key,value) VALUES (?,?)')
    .run(BOARD_HOSTED_ADOPTED_KEY, '1')
  database
    .query(
      `INSERT INTO board_claim
       (record_id,project,subject_kind,subject_value,holder_kind,holder_session,duration_ms,taken_at,renewed_at,lapses_at)
       VALUES (?,'claim-routing-project','task','DEV-9','architect','stale-holder',60000,?,?,?)`,
    )
    .run(
      newRecordId(),
      '2026-10-05T11:00:00.000Z',
      '2026-10-05T11:00:00.000Z',
      '2027-10-05T11:00:00.000Z',
    )
  const message: HostedBoardMessage = {
    id: newRecordId(),
    kind: 'notice',
    threadRootId: null,
    title: 'Task notice',
    body: 'For the live task claim.',
    audience: 'task:DEV-9',
    origin: {
      kind: 'architect',
      session: 'author',
      harness: 'claude-code',
      project: 'claim-routing-project',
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
    scopeProjectIds: [projectId],
    recipientUserIds: [],
    claimId: null,
    authorUserId: newRecordId(),
    authorSession: 'author',
    ackRequired: false,
    ackDeadline: null,
  }
  const hostedClaim: HostedBoardClaim = {
    id: newRecordId(),
    project: 'claim-routing-project',
    subject: { kind: 'task', value: 'DEV-9' },
    holder: newRecordId(),
    holderSession: 'hosted-holder',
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
  }
  const row = { message, tags: [] }

  expect(await cachedMessageAddressed(row, 'hosted-holder', clock, database, [hostedClaim])).toBe(
    true,
  )
  expect(await cachedMessageAddressed(row, 'stale-holder', clock, database, [hostedClaim])).toBe(
    false,
  )
})
