import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { SESSION_LIVE_MS } from '../../../shared/session-liveness.ts'
import { createMemoryRecordApiClient } from '../../test/fixtures/record-api.ts'
import { db } from '../database/db.ts'
import type { HostedBoardClaim, HostedBoardMessage } from '../record/record-board-contract.ts'
import { BOARD_CACHE_OWNER_KEY } from './board-hosted-cache.ts'
import { BOARD_HOSTED_ADOPTED_KEY } from './board-mode.ts'
import { boardAcknowledge, boardStatus } from './board-operations.ts'
import { WITHDRAWAL_SUPERSESSION_GRACE_MS } from './board-push-policy.ts'
import { markBoardDeliveryDelivered, pendingBoardDelivery } from './board-push-service.ts'
import { acknowledgeNotice, postNotice, withdrawNotice } from './board-service.ts'

function cacheHostedTaskNotice(input: {
  task: string
  clock: number
  ackRequired?: boolean
}): HostedBoardMessage {
  const database = db()
  database
    .query('INSERT OR IGNORE INTO project(record_id,name,path,settings) VALUES (?,?,?,?)')
    .run(newRecordId(), 'push-project', '/tmp/push-project', '{}')
  const project = database
    .query("SELECT record_id FROM project WHERE name='push-project'")
    .get() as { record_id: string }
  const message: HostedBoardMessage = {
    id: newRecordId(),
    kind: 'notice',
    purpose: input.ackRequired ? 'request' : 'information',
    threadRootId: null,
    title: `Task ${input.task}`,
    body: 'Hosted task-audience body.',
    audience: `task:${input.task}`,
    origin: {
      kind: 'architect',
      session: 'hosted-task-author',
      harness: 'claude-code',
      project: 'push-project',
      projectStored: true,
      runId: null,
    },
    senderTags: [],
    createdAt: new Date(input.clock).toISOString(),
    expiresAt: new Date(input.clock + 60_000).toISOString(),
    withdrawnAt: null,
    state: 'open',
    acceptedReplyId: null,
    acceptedBy: null,
    acceptedAt: null,
    noteId: null,
    notePendingError: null,
    revision: '1',
    scopeProjectIds: [project.record_id],
    recipientUserIds: [],
    claimId: null,
    authorUserId: newRecordId(),
    authorSession: 'hosted-task-author',
    ackRequired: input.ackRequired ?? false,
    ackDeadline: input.ackRequired ? new Date(input.clock + 30_000).toISOString() : null,
  }
  database
    .query(
      'INSERT INTO hosted_board_message_cache(id,kind,thread_root_id,revision,payload) VALUES (?,?,?,?,?)',
    )
    .run(message.id, message.kind, null, message.revision, JSON.stringify(message))
  return message
}

function hostedTaskClaim(reader: string, task: string, clock: number): HostedBoardClaim {
  return {
    id: newRecordId(),
    project: 'push-project',
    subject: { kind: 'task', value: task },
    holder: newRecordId(),
    holderSession: reader,
    note: null,
    runId: null,
    takenAt: new Date(clock - 1_000).toISOString(),
    renewedAt: new Date(clock - 1_000).toISOString(),
    lapsesAt: new Date(clock + 60_000).toISOString(),
    live: true,
    closedAt: null,
    closeReason: null,
    previousClaimIds: [],
    supersededByClaimId: null,
  }
}

function adoptHostedTaskCache(userId = newRecordId()) {
  db()
    .query('INSERT INTO schema_meta(key,value) VALUES (?,?),(?,?),(?,?)')
    .run(
      BOARD_CACHE_OWNER_KEY,
      userId,
      'board_hosted_signed_in_user',
      userId,
      BOARD_HOSTED_ADOPTED_KEY,
      '1',
    )
}

test('hosted pending acknowledgements prefetch task claims once for the batch', async () => {
  const clock = Date.parse('2026-10-31T12:00:00.000Z')
  const reader = 'hosted-task-ack-reader'
  adoptHostedTaskCache()
  const tasks = ['DEV-1', 'DEV-2', 'DEV-3']
  for (const task of tasks) cacheHostedTaskNotice({ task, clock, ackRequired: true })
  db()
    .query(
      `INSERT INTO presence(session_id,harness,role,machine,project,project_record_id,cwd,current_task_key,first_seen,last_seen)
       VALUES (?,'claude-code','architect','test','push-project',(SELECT record_id FROM project WHERE name='push-project'),'/tmp',NULL,?,?)`,
    )
    .run(reader, new Date(clock - 1_000).toISOString(), new Date(clock + 1).toISOString())
  let calls = 0
  const client = {
    ...createMemoryRecordApiClient(),
    listBoardClaims: async () => {
      calls++
      return {
        claims: tasks.map((task) => hostedTaskClaim(reader, task, clock)),
        nextCursor: null,
      }
    },
  }

  const pending = await pendingBoardDelivery({
    session: reader,
    budgetMs: 0,
    clock: clock + 1,
    refresh: async () => ({ status: 'success' as const, applied: 0 }),
    client,
  })

  expect(calls).toBe(1)
  expect(pending.pendingAcknowledgements).toHaveLength(tasks.length)
})

test('a failed pending-delivery claim read stops with the side-channel remedy and never uses a local claim', async () => {
  const clock = Date.parse('2026-10-31T12:10:00.000Z')
  const reader = 'stale-local-task-holder'
  adoptHostedTaskCache()
  const message = cacheHostedTaskNotice({ task: 'DEV-FAIL', clock })
  db()
    .query(
      `INSERT INTO board_claim
       (record_id,project,subject_kind,subject_value,holder_kind,holder_session,duration_ms,taken_at,renewed_at,lapses_at)
       VALUES (?,'push-project','task','DEV-FAIL','architect',?,60000,?,?,?)`,
    )
    .run(
      newRecordId(),
      reader,
      new Date(clock - 1_000).toISOString(),
      new Date(clock - 1_000).toISOString(),
      new Date(clock + 60_000).toISOString(),
    )
  let calls = 0
  const client = {
    ...createMemoryRecordApiClient(),
    listBoardClaims: async (): Promise<never> => {
      calls++
      throw new Error('claims unavailable')
    },
  }

  const pending = await pendingBoardDelivery({
    session: reader,
    budgetMs: 0,
    clock: clock + 1,
    refresh: async () => ({ status: 'success' as const, applied: 0 }),
    client,
  })

  expect(calls).toBe(1)
  expect(pending).toMatchObject({
    delivery: [],
    pendingAcknowledgements: [],
    stopped: true,
    warning:
      'hosted board delivery stopped: claims unavailable; notices stay queued for the next successful refresh',
  })
  expect(pending.delivery.map((item) => item.id)).not.toContain(message.id)
})

test('pending delivery skips hosted claims when task messages are absent or already complete', async () => {
  const clock = Date.parse('2026-10-31T12:20:00.000Z')
  const reader = 'completed-hosted-task-reader'
  adoptHostedTaskCache()
  let calls = 0
  const client = {
    ...createMemoryRecordApiClient(),
    listBoardClaims: async () => {
      calls++
      return { claims: [], nextCursor: null }
    },
  }
  const read = () =>
    pendingBoardDelivery({
      session: reader,
      budgetMs: 0,
      clock: clock + 1,
      refresh: async () => ({ status: 'success' as const, applied: 0 }),
      client,
    })

  await read()
  expect(calls).toBe(0)

  const message = cacheHostedTaskNotice({ task: 'DEV-DONE', clock, ackRequired: true })
  db()
    .query(
      `INSERT INTO hosted_board_receipt_cache
       (record_id,message_id,reader_session,audience_at_posting,delivered_at,acknowledged_at,pending_sync)
       VALUES (?,?,?,1,?,?,0)`,
    )
    .run(
      newRecordId(),
      message.id,
      reader,
      new Date(clock).toISOString(),
      new Date(clock).toISOString(),
    )
  await read()
  expect(calls).toBe(0)
})

test('only the final delivered local replacement reports its withdrawal', async () => {
  const clock = Date.parse('2026-10-30T10:00:00.000Z')
  const reader = 'local-withdrawal-reader'
  db()
    .query(
      `INSERT INTO presence(session_id,harness,role,machine,project,project_record_id,cwd,current_task_key,first_seen,last_seen)
       VALUES (?,'claude-code','architect','test','push-project',(SELECT record_id FROM project WHERE name='push-project'),'/tmp',NULL,?,?)`,
    )
    .run(
      reader,
      new Date(clock).toISOString(),
      new Date(clock + WITHDRAWAL_SUPERSESSION_GRACE_MS).toISOString(),
    )
  const notice = postNotice(
    {
      audience: `session:${reader}`,
      title: 'Load gate: HOLD',
      body: 'Pause for this request.',
      purpose: 'request',
    },
    {},
    clock,
  )
  db()
    .query(
      `INSERT INTO board_receipt
       (record_id,message_record_id,reader_session,audience_at_posting,delivered_at)
       VALUES (?,?,?,?,?)`,
    )
    .run(newRecordId(), notice.recordId, reader, 1, new Date(clock + 1).toISOString())
  withdrawNotice(notice.recordId, {}, clock + 2)
  const replacement = postNotice(
    {
      audience: 'session:different-local-reader',
      title: 'Load gate: HOLD',
      body: 'This later root replaces the withdrawn notice.',
      purpose: 'request',
    },
    {},
    clock + 3,
  )
  db()
    .query(
      "UPDATE board_message SET author_kind='architect',author_session=? WHERE record_id IN (?,?)",
    )
    .run('load-gate-author', notice.recordId, replacement.recordId)

  expect(
    db()
      .query('SELECT 1 FROM board_receipt WHERE message_record_id=? AND reader_session=?')
      .get(replacement.recordId, reader),
  ).toBeNull()
  expect(
    (
      await pendingBoardDelivery({
        session: reader,
        budgetMs: 0,
        clock: clock + 2 + WITHDRAWAL_SUPERSESSION_GRACE_MS,
      })
    ).delivery.map((item) => item.id),
  ).toEqual([`withdrawn:${notice.number}`])
  db()
    .query('UPDATE board_message SET audience=? WHERE record_id=?')
    .run(`session:${reader}`, replacement.recordId)
  expect(
    (
      await pendingBoardDelivery({
        session: reader,
        budgetMs: 0,
        clock: clock + 2 + WITHDRAWAL_SUPERSESSION_GRACE_MS,
      })
    ).delivery.map((item) => item.id),
  ).toEqual([`withdrawn:${notice.number}`, String(replacement.number)])
  db()
    .query(
      `INSERT INTO board_receipt
       (record_id,message_record_id,reader_session,audience_at_posting,delivered_at)
       VALUES (?,?,?,?,?)`,
    )
    .run(newRecordId(), replacement.recordId, reader, 0, new Date(clock + 4).toISOString())
  for (const lastSeen of [
    pendingClockFor(clock + 4),
    pendingClockFor(clock + 4) - SESSION_LIVE_MS - 1,
  ]) {
    db()
      .query('UPDATE presence SET last_seen=? WHERE session_id=?')
      .run(new Date(lastSeen).toISOString(), reader)
    expect(
      (
        await pendingBoardDelivery({
          session: reader,
          budgetMs: 0,
          clock: pendingClockFor(clock + 4),
        })
      ).delivery.map((item) => item.id),
    ).toEqual([])
  }
  const replacementWithdrawnAt = new Date(clock + 5).toISOString()
  withdrawNotice(replacement.recordId, {}, clock + 5)

  expect(
    (
      await pendingBoardDelivery({
        session: reader,
        budgetMs: 0,
        clock: clock + 5 + WITHDRAWAL_SUPERSESSION_GRACE_MS - 1,
      })
    ).delivery,
  ).toEqual([])
  const pendingClock = clock + 5 + WITHDRAWAL_SUPERSESSION_GRACE_MS
  const pending = await pendingBoardDelivery({
    session: reader,
    budgetMs: 0,
    clock: pendingClock,
  })
  expect(pending.delivery).toEqual([
    {
      id: `withdrawn:${replacement.number}`,
      text: `WITHDRAWN: "Load gate: HOLD" (${replacement.number}) was withdrawn by its author at ${replacementWithdrawnAt}; anything you paused for it may resume.`,
      requiresAcknowledgement: false,
      createdAt: replacementWithdrawnAt,
      deliveredAt: null,
      purpose: 'information',
    },
  ])
  expect(
    (await pendingBoardDelivery({ session: 'never-reached', budgetMs: 0, clock: pendingClock }))
      .delivery,
  ).toEqual([])

  await markBoardDeliveryDelivered({
    session: reader,
    ids: pending.delivery.map((item) => item.id),
    clock: pendingClock + 1,
  })
  expect(
    db()
      .query(
        'SELECT source,delivered_at FROM board_withdrawal_delivery WHERE reader_session=? AND message_record_id=?',
      )
      .get(reader, replacement.recordId),
  ).toEqual({ source: 'local', delivered_at: new Date(pendingClock + 1).toISOString() })
  expect(
    (
      await pendingBoardDelivery({
        session: reader,
        budgetMs: 0,
        clock: pendingClock + 2,
      })
    ).delivery,
  ).toEqual([])
})

const pendingClockFor = (withdrawnAt: number): number =>
  withdrawnAt + WITHDRAWAL_SUPERSESSION_GRACE_MS

test('acknowledgement stamps the local withdrawal that was emitted before supersession', async () => {
  const clock = Date.parse('2026-10-30T10:45:00.000Z')
  const reader = 'withdrawal-ack-race-reader'
  const notice = postNotice(
    {
      audience: `session:${reader}`,
      title: 'Deploy gate: HOLD',
      body: 'Pause for this request.',
      purpose: 'request',
    },
    {},
    clock,
  )
  db()
    .query(
      `INSERT INTO board_receipt
       (record_id,message_record_id,reader_session,audience_at_posting,delivered_at)
       VALUES (?,?,?,?,?)`,
    )
    .run(newRecordId(), notice.recordId, reader, 1, new Date(clock + 1).toISOString())
  withdrawNotice(notice.recordId, {}, clock + 2)
  const pendingClock = pendingClockFor(clock + 2)
  const pending = await pendingBoardDelivery({
    session: reader,
    budgetMs: 0,
    clock: pendingClock,
  })
  expect(pending.delivery.map((item) => item.id)).toEqual([`withdrawn:${notice.number}`])

  const replacement = postNotice(
    {
      audience: `session:${reader}`,
      title: 'Deploy gate: HOLD',
      body: 'This later root supersedes the withdrawal.',
      purpose: 'request',
    },
    {},
    clock + 3,
  )
  db()
    .query(
      "UPDATE board_message SET author_kind='architect',author_session=? WHERE record_id IN (?,?)",
    )
    .run('deploy-gate-author', notice.recordId, replacement.recordId)
  db()
    .query(
      `INSERT INTO board_receipt
       (record_id,message_record_id,reader_session,audience_at_posting,delivered_at)
       VALUES (?,?,?,?,?)`,
    )
    .run(newRecordId(), replacement.recordId, reader, 1, new Date(clock + 4).toISOString())

  await markBoardDeliveryDelivered({
    session: reader,
    ids: pending.delivery.map((item) => item.id),
    clock: pendingClock + 1,
    env: { BOTTEGA_RECORD_API_URL: 'https://record.test' },
  })
  expect(
    db()
      .query(
        'SELECT source FROM board_withdrawal_delivery WHERE reader_session=? AND message_record_id=?',
      )
      .get(reader, notice.recordId),
  ).toEqual({ source: 'local' })
  expect(
    (
      await pendingBoardDelivery({ session: reader, budgetMs: 0, clock: pendingClock + 2 })
    ).delivery.map((item) => item.id),
  ).not.toContain(`withdrawn:${notice.number}`)
})

test('an adoption-retired local notice does not report an author withdrawal', async () => {
  const clock = Date.parse('2026-10-30T10:30:00.000Z')
  const reader = 'adoption-retirement-reader'
  const notice = postNotice(
    {
      audience: `session:${reader}`,
      title: 'Still open hosted',
      body: 'This local row was retired by adoption.',
      purpose: 'information',
    },
    {},
    clock,
  )
  db()
    .query(
      `INSERT INTO board_receipt
       (record_id,message_record_id,reader_session,audience_at_posting,delivered_at)
       VALUES (?,?,?,?,?)`,
    )
    .run(newRecordId(), notice.recordId, reader, 1, new Date(clock + 1).toISOString())
  db()
    .query("UPDATE board_message SET withdrawn_at=?,withdrawn_reason='adopted' WHERE record_id=?")
    .run(new Date(clock + 2).toISOString(), notice.recordId)

  expect(
    (
      await pendingBoardDelivery({
        session: reader,
        budgetMs: 0,
        clock: clock + 1 + WITHDRAWAL_SUPERSESSION_GRACE_MS,
      })
    ).delivery,
  ).toEqual([])
})

test('a withdrawn addressed hosted replacement still supersedes the prior withdrawal', async () => {
  const clock = Date.parse('2026-10-30T11:00:00.000Z')
  db().query('INSERT INTO schema_meta(key,value) VALUES (?,?)').run(BOARD_HOSTED_ADOPTED_KEY, '1')
  const refresh = async () => ({ status: 'success' as const, applied: 0 })
  const reader = 'hosted-withdrawal-reader'
  db()
    .query(
      `INSERT INTO presence(session_id,harness,role,machine,project,project_record_id,cwd,current_task_key,first_seen,last_seen)
       VALUES (?,'claude-code','architect','test','push-project',(SELECT record_id FROM project WHERE name='push-project'),'/tmp',NULL,?,?)`,
    )
    .run(
      reader,
      new Date(clock).toISOString(),
      new Date(clock + WITHDRAWAL_SUPERSESSION_GRACE_MS).toISOString(),
    )
  const userId = newRecordId()
  const messageId = newRecordId()
  const deliveredAt = new Date(clock).toISOString()
  const withdrawnAt = new Date(clock + 1).toISOString()
  const setMeta = db().query(
    'INSERT INTO schema_meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
  )
  setMeta.run('board_hosted_cache_owner', userId)
  setMeta.run('board_hosted_signed_in_user', userId)
  const message = {
    id: messageId,
    kind: 'notice',
    purpose: 'information' as const,
    threadRootId: null,
    title: 'Load gate: HOLD',
    body: 'Hosted body',
    audience: `session:${reader}`,
    origin: {
      kind: 'architect',
      session: 'hosted-author',
      harness: 'claude-code',
      project: PLATFORM_SLUG,
      projectStored: true,
      runId: null,
    },
    senderTags: [],
    createdAt: new Date(clock - 1_000).toISOString(),
    expiresAt: new Date(clock + 60_000).toISOString(),
    withdrawnAt,
    state: 'withdrawn',
    acceptedReplyId: null,
    acceptedBy: null,
    acceptedAt: null,
    noteId: null,
    notePendingError: null,
    revision: '2',
    scopeProjectIds: [],
    recipientUserIds: [],
    claimId: null,
    authorUserId: userId,
    authorSession: 'hosted-author',
    ackRequired: false,
    ackDeadline: null,
  }
  db()
    .query(
      'INSERT INTO hosted_board_message_cache(id,kind,thread_root_id,revision,payload) VALUES (?,?,?,?,?)',
    )
    .run(message.id, message.kind, null, message.revision, JSON.stringify(message))
  db()
    .query(
      `INSERT INTO hosted_board_receipt_cache
       (record_id,message_id,reader_session,audience_at_posting,delivered_at,acknowledged_at,pending_sync)
       VALUES (?,?,?,1,?,NULL,0)`,
    )
    .run(newRecordId(), message.id, reader, deliveredAt)

  const replacement = {
    ...message,
    id: newRecordId(),
    audience: 'session:different-hosted-reader',
    createdAt: new Date(clock + 2).toISOString(),
    withdrawnAt: null as string | null,
    state: 'live',
    revision: '1',
    expiresAt: new Date(clock + 10 * 60_000).toISOString(),
  }
  db()
    .query(
      'INSERT INTO hosted_board_message_cache(id,kind,thread_root_id,revision,payload) VALUES (?,?,?,?,?)',
    )
    .run(replacement.id, replacement.kind, null, replacement.revision, JSON.stringify(replacement))

  const originalPendingClock = clock + 1 + WITHDRAWAL_SUPERSESSION_GRACE_MS
  expect(
    db()
      .query('SELECT 1 FROM hosted_board_receipt_cache WHERE message_id=? AND reader_session=?')
      .get(replacement.id, reader),
  ).toBeNull()
  expect(
    (
      await pendingBoardDelivery({
        session: reader,
        budgetMs: 0,
        clock: originalPendingClock,
        refresh,
      })
    ).delivery.map((item) => item.id),
  ).toEqual([`withdrawn:${message.id}`])
  replacement.audience = `session:${reader}`
  db()
    .query('UPDATE hosted_board_message_cache SET payload=? WHERE id=?')
    .run(JSON.stringify(replacement), replacement.id)
  expect(
    (
      await pendingBoardDelivery({
        session: reader,
        budgetMs: 0,
        clock: originalPendingClock,
        refresh,
      })
    ).delivery.map((item) => item.id),
  ).toEqual([`withdrawn:${message.id}`, replacement.id])
  db()
    .query(
      `INSERT INTO hosted_board_receipt_cache
       (record_id,message_id,reader_session,audience_at_posting,delivered_at,acknowledged_at,pending_sync)
       VALUES (?,?,?,1,?,NULL,0)`,
    )
    .run(newRecordId(), replacement.id, reader, new Date(clock + 3).toISOString())
  for (const lastSeen of [originalPendingClock, originalPendingClock - SESSION_LIVE_MS - 1]) {
    db()
      .query('UPDATE presence SET last_seen=? WHERE session_id=?')
      .run(new Date(lastSeen).toISOString(), reader)
    expect(
      (
        await pendingBoardDelivery({
          session: reader,
          budgetMs: 0,
          clock: originalPendingClock,
          refresh,
        })
      ).delivery.map((item) => item.id),
    ).toEqual([])
  }
  const replacementWithdrawnAt = new Date(clock + 4).toISOString()
  replacement.withdrawnAt = replacementWithdrawnAt
  replacement.state = 'withdrawn'
  replacement.revision = '2'
  db()
    .query('UPDATE hosted_board_message_cache SET revision=?,payload=? WHERE id=?')
    .run(replacement.revision, JSON.stringify(replacement), replacement.id)

  const pendingClock = clock + 4 + WITHDRAWAL_SUPERSESSION_GRACE_MS
  const pending = await pendingBoardDelivery({
    session: reader,
    budgetMs: 0,
    clock: pendingClock,
    refresh,
  })
  expect(pending.delivery.map((item) => item.id)).toEqual([`withdrawn:${replacement.id}`])
  expect(pending.delivery[0]!.text).toBe(
    `WITHDRAWN: "Load gate: HOLD" (${replacement.id}) was withdrawn by its author at ${replacementWithdrawnAt}; anything you paused for it may resume.`,
  )
  await markBoardDeliveryDelivered({
    session: reader,
    ids: pending.delivery.map((item) => item.id),
    clock: pendingClock + 1,
    env: { BOTTEGA_RECORD_API_URL: 'https://record.test' },
  })
  expect(
    db()
      .query(
        'SELECT source FROM board_withdrawal_delivery WHERE reader_session=? AND message_record_id=?',
      )
      .get(reader, replacement.id),
  ).toEqual({ source: 'hosted' })
  expect(
    (
      await pendingBoardDelivery({
        session: reader,
        budgetMs: 0,
        clock: pendingClock + 2,
        refresh,
      })
    ).delivery,
  ).toEqual([])
})

test('acknowledgement stamps the hosted withdrawal that was emitted before supersession', async () => {
  const clock = Date.parse('2026-10-30T11:30:00.000Z')
  const reader = 'hosted-withdrawal-ack-race-reader'
  const userId = newRecordId()
  db()
    .query('INSERT INTO schema_meta(key,value) VALUES (?,?),(?,?)')
    .run(BOARD_CACHE_OWNER_KEY, userId, 'board_hosted_signed_in_user', userId)
  db().query('INSERT INTO schema_meta(key,value) VALUES (?,?)').run(BOARD_HOSTED_ADOPTED_KEY, '1')
  const refresh = async () => ({ status: 'success' as const, applied: 0 })
  const notice: HostedBoardMessage = {
    id: newRecordId(),
    kind: 'notice',
    purpose: 'request',
    threadRootId: null,
    title: 'Deploy gate: HOLD',
    body: 'Pause for this hosted request.',
    audience: `session:${reader}`,
    origin: {
      kind: 'architect',
      session: 'hosted-deploy-gate-author',
      harness: 'claude-code',
      project: PLATFORM_SLUG,
      projectStored: true,
      runId: null,
    },
    senderTags: [],
    createdAt: new Date(clock).toISOString(),
    expiresAt: new Date(clock + 10 * 60_000).toISOString(),
    withdrawnAt: new Date(clock + 2).toISOString(),
    state: 'withdrawn',
    acceptedReplyId: null,
    acceptedBy: null,
    acceptedAt: null,
    noteId: null,
    notePendingError: null,
    revision: '2',
    scopeProjectIds: [],
    recipientUserIds: [],
    claimId: null,
    authorUserId: userId,
    authorSession: 'hosted-deploy-gate-author',
    ackRequired: false,
    ackDeadline: null,
  }
  db()
    .query(
      'INSERT INTO hosted_board_message_cache(id,kind,thread_root_id,revision,payload) VALUES (?,?,?,?,?)',
    )
    .run(notice.id, notice.kind, null, notice.revision, JSON.stringify(notice))
  db()
    .query(
      `INSERT INTO hosted_board_receipt_cache
       (record_id,message_id,reader_session,audience_at_posting,delivered_at,acknowledged_at,pending_sync)
       VALUES (?,?,?,1,?,NULL,0)`,
    )
    .run(newRecordId(), notice.id, reader, new Date(clock + 1).toISOString())

  const pendingClock = pendingClockFor(clock + 2)
  const pending = await pendingBoardDelivery({
    session: reader,
    budgetMs: 0,
    clock: pendingClock,
    refresh,
  })
  expect(pending.delivery.map((item) => item.id)).toEqual([`withdrawn:${notice.id}`])

  const replacement: HostedBoardMessage = {
    ...notice,
    id: newRecordId(),
    body: 'This later hosted root supersedes the withdrawal.',
    createdAt: new Date(clock + 3).toISOString(),
    withdrawnAt: null,
    state: 'live',
    revision: '1',
  }
  db()
    .query(
      'INSERT INTO hosted_board_message_cache(id,kind,thread_root_id,revision,payload) VALUES (?,?,?,?,?)',
    )
    .run(replacement.id, replacement.kind, null, replacement.revision, JSON.stringify(replacement))
  db()
    .query(
      `INSERT INTO hosted_board_receipt_cache
       (record_id,message_id,reader_session,audience_at_posting,delivered_at,acknowledged_at,pending_sync)
       VALUES (?,?,?,1,?,NULL,0)`,
    )
    .run(newRecordId(), replacement.id, reader, new Date(clock + 4).toISOString())

  await markBoardDeliveryDelivered({
    session: reader,
    ids: pending.delivery.map((item) => item.id),
    clock: pendingClock + 1,
    env: { BOTTEGA_RECORD_API_URL: 'https://record.test' },
  })
  expect(
    db()
      .query(
        'SELECT source FROM board_withdrawal_delivery WHERE reader_session=? AND message_record_id=?',
      )
      .get(reader, notice.id),
  ).toEqual({ source: 'hosted' })
  expect(
    (
      await pendingBoardDelivery({
        session: reader,
        budgetMs: 0,
        clock: pendingClock + 2,
        refresh,
      })
    ).delivery.map((item) => item.id),
  ).not.toContain(`withdrawn:${notice.id}`)
})

test('hosted withdrawal resolution stays within the gate budget for a large signed-in cache', async () => {
  const clock = Date.parse('2026-10-30T12:00:00.000Z')
  const reader = 'large-cache-withdrawal-reader'
  const userId = newRecordId()
  const database = db()
  database
    .query(
      `INSERT INTO presence(session_id,harness,role,machine,project,project_record_id,cwd,current_task_key,first_seen,last_seen)
       VALUES (?,'claude-code','architect','test','push-project',(SELECT record_id FROM project WHERE name='push-project'),'/tmp',NULL,?,?)`,
    )
    .run(reader, new Date(clock - 2_000).toISOString(), new Date(clock).toISOString())
  database
    .query('INSERT INTO schema_meta(key,value) VALUES (?,?),(?,?)')
    .run(BOARD_CACHE_OWNER_KEY, userId, 'board_hosted_signed_in_user', userId)
  database
    .query('INSERT INTO schema_meta(key,value) VALUES (?,?)')
    .run(BOARD_HOSTED_ADOPTED_KEY, '1')
  const refresh = async () => ({ status: 'success' as const, applied: 0 })
  const putMessage = database.query(
    'INSERT INTO hosted_board_message_cache(id,kind,thread_root_id,revision,payload) VALUES (?,?,?,?,?)',
  )
  const root = (index: number): HostedBoardMessage => ({
    id: newRecordId(),
    kind: 'notice',
    purpose: 'information',
    threadRootId: null,
    title: `Unrelated ${index}: HOLD`,
    body: 'This live root is not addressed to the withdrawal reader.',
    audience: `session:other-reader-${index}`,
    origin: {
      kind: 'architect',
      session: `bulk-author-${index}`,
      harness: 'claude-code',
      project: PLATFORM_SLUG,
      projectStored: true,
      runId: null,
    },
    senderTags: [],
    createdAt: new Date(clock - 1_000).toISOString(),
    expiresAt: new Date(clock + 60_000).toISOString(),
    withdrawnAt: null,
    state: 'live',
    acceptedReplyId: null,
    acceptedBy: null,
    acceptedAt: null,
    noteId: null,
    notePendingError: null,
    revision: '1',
    scopeProjectIds: [],
    recipientUserIds: [],
    claimId: null,
    authorUserId: userId,
    authorSession: `bulk-author-${index}`,
    ackRequired: false,
    ackDeadline: null,
  })
  for (let index = 0; index < 1140; index++) {
    const message = root(index)
    putMessage.run(message.id, message.kind, null, message.revision, JSON.stringify(message))
  }
  const withdrawnAt = new Date(clock).toISOString()
  const pendingRoot = root(1140)
  const withdrawn = {
    ...pendingRoot,
    title: 'Target: HOLD',
    audience: `session:${reader}`,
    authorSession: 'target-author',
    origin: {
      ...pendingRoot.origin,
      session: 'target-author',
    },
    withdrawnAt,
    state: 'withdrawn',
    revision: '2',
  } satisfies HostedBoardMessage
  putMessage.run(withdrawn.id, withdrawn.kind, null, withdrawn.revision, JSON.stringify(withdrawn))
  database
    .query(
      `INSERT INTO hosted_board_receipt_cache
       (record_id,message_id,reader_session,audience_at_posting,delivered_at,acknowledged_at,pending_sync)
       VALUES (?,?,?,1,?,NULL,0)`,
    )
    .run(newRecordId(), withdrawn.id, reader, new Date(clock - 500).toISOString())

  expect(
    (
      await pendingBoardDelivery({
        session: reader,
        budgetMs: 0,
        clock: clock + WITHDRAWAL_SUPERSESSION_GRACE_MS,
        refresh,
      })
    ).delivery.map((item) => item.id),
  ).toEqual([`withdrawn:${withdrawn.id}`])
})

test('hosted pending acknowledgement resolution excludes local, acknowledged, and unaddressed notices', async () => {
  const clock = Date.parse('2026-10-07T12:00:00.000Z')
  db()
    .query(
      `INSERT INTO presence(session_id,harness,role,machine,project,project_record_id,cwd,current_task_key,first_seen,last_seen)
     VALUES ('push-reader','claude-code','architect','test','push-project',(SELECT record_id FROM project WHERE name='push-project'),'/tmp',NULL,?,?)`,
    )
    .run(new Date(clock - 1_000).toISOString(), new Date(clock).toISOString())
  const local = postNotice(
    {
      audience: 'project:push-project',
      title: 'Local',
      body: 'Local body',
      ackRequired: true,
      deadlineMs: 30_000,
      purpose: 'request',
    },
    {},
    clock,
  )
  const olderLocal = postNotice(
    {
      audience: 'project:push-project',
      title: 'Older local',
      body: 'Do not ask this reader to acknowledge.',
      ackRequired: true,
      deadlineMs: 30_000,
      purpose: 'request',
    },
    {},
    clock - 2_000,
  )
  postNotice(
    {
      audience: 'project:push-project',
      title: 'Older standing local',
      body: 'Acknowledge this standing rule.',
      ackRequired: true,
      deadlineMs: 30_000,
      purpose: 'standing',
    },
    {},
    clock - 2_000,
  )
  const acknowledged = postNotice(
    {
      audience: 'project:push-project',
      title: 'Done',
      body: 'Done body',
      ackRequired: true,
      purpose: 'request',
    },
    {},
    clock + 1,
  )
  acknowledgeNotice(acknowledged.recordId, { CLAUDE_CODE_SESSION_ID: 'push-reader' }, clock + 2)
  const setMeta = db().query(
    'INSERT INTO schema_meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
  )
  setMeta.run('board_hosted_cache_owner', 'user-1')
  setMeta.run('board_hosted_signed_in_user', 'user-1')
  setMeta.run(BOARD_HOSTED_ADOPTED_KEY, '1')
  const refresh = async () => ({ status: 'success' as const, applied: 0 })
  const hosted = {
    id: '01990000-0000-7000-8000-000000000111',
    kind: 'notice',
    threadRootId: null,
    title: 'Hosted',
    body: 'Hosted body',
    audience: 'project:push-project',
    origin: {
      kind: 'operator',
      session: null,
      harness: null,
      project: null,
      runId: null,
    },
    senderTags: [],
    createdAt: new Date(clock).toISOString(),
    expiresAt: new Date(clock + 60_000).toISOString(),
    withdrawnAt: null,
    state: 'open',
    acceptedReplyId: null,
    acceptedBy: null,
    acceptedAt: null,
    noteId: null,
    notePendingError: null,
    revision: '1',
    scopeProjectIds: [],
    recipientUserIds: [],
    claimId: null,
    authorUserId: 'user-1',
    authorSession: null,
    ackRequired: true,
    purpose: 'request',
    ackDeadline: new Date(clock + 30_000).toISOString(),
  }
  db()
    .query(
      'INSERT INTO hosted_board_message_cache(id,kind,thread_root_id,revision,payload) VALUES (?,?,?,?,?)',
    )
    .run(hosted.id, hosted.kind, null, hosted.revision, JSON.stringify(hosted))
  const olderHosted = {
    ...hosted,
    id: '01990000-0000-7000-8000-000000000112',
    title: 'Older hosted',
    createdAt: new Date(clock - 2_000).toISOString(),
  }
  db()
    .query(
      'INSERT INTO hosted_board_message_cache(id,kind,thread_root_id,revision,payload) VALUES (?,?,?,?,?)',
    )
    .run(olderHosted.id, olderHosted.kind, null, olderHosted.revision, JSON.stringify(olderHosted))
  const olderStandingHosted = {
    ...olderHosted,
    id: '01990000-0000-7000-8000-000000000113',
    title: 'Older standing hosted',
    purpose: 'standing',
  }
  db()
    .query(
      'INSERT INTO hosted_board_message_cache(id,kind,thread_root_id,revision,payload) VALUES (?,?,?,?,?)',
    )
    .run(
      olderStandingHosted.id,
      olderStandingHosted.kind,
      null,
      olderStandingHosted.revision,
      JSON.stringify(olderStandingHosted),
    )

  const pending = await pendingBoardDelivery({
    session: 'push-reader',
    budgetMs: 1,
    clock: clock + 3,
    refresh,
  })
  expect(pending.delivery.map((notice) => notice.id)).toEqual([hosted.id])
  expect(pending.pendingAcknowledgements.map((notice) => notice.id)).toEqual([hosted.id])
  expect(pending.delivery.map((notice) => notice.id)).not.toContain(String(local.number))
  expect(pending.delivery.map((notice) => notice.id)).not.toContain(String(olderLocal.number))
  expect(pending.pendingAcknowledgements.map((notice) => notice.id)).not.toContain(olderHosted.id)

  const afterDeadline = await pendingBoardDelivery({
    session: 'push-reader',
    budgetMs: 0,
    clock: clock + 30_001,
    refresh,
  })
  expect(afterDeadline.pendingAcknowledgements).toEqual([])
  expect(afterDeadline.delivery).toEqual([])
})

test('a hosted acknowledgement immediately clears delivery from verified or unverified cache state', async () => {
  const clock = Date.parse('2026-10-15T13:54:00.000Z')
  const session = 'hosted-ack-reader'
  const userId = newRecordId()
  const messageId = newRecordId()
  db()
    .query(
      `INSERT INTO presence(session_id,harness,role,machine,project,project_record_id,cwd,current_task_key,first_seen,last_seen)
       VALUES (?,'claude-code','architect','test',?,(SELECT record_id FROM project WHERE name=?),'/tmp',NULL,?,?)`,
    )
    .run(
      session,
      PLATFORM_SLUG,
      PLATFORM_SLUG,
      new Date(clock - 1_000).toISOString(),
      new Date(clock).toISOString(),
    )
  const setMeta = db().query(
    'INSERT INTO schema_meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
  )
  setMeta.run(BOARD_HOSTED_ADOPTED_KEY, '1')
  setMeta.run('board_hosted_cache_owner', userId)
  setMeta.run('board_hosted_signed_in_user', userId)
  const message = {
    id: messageId,
    kind: 'notice',
    purpose: 'standing',
    threadRootId: null,
    title: 'Standing notice',
    body: 'Acknowledge this notice.',
    audience: `session:${session}`,
    audienceDescription: `session:${session}`,
    origin: {
      kind: 'architect',
      session: 'posting-session',
      harness: 'claude-code',
      project: PLATFORM_SLUG,
      projectStored: true,
      runId: null,
    },
    senderTags: [],
    createdAt: new Date(clock).toISOString(),
    expiresAt: new Date(clock + 60_000).toISOString(),
    withdrawnAt: null,
    state: 'open',
    acceptedReplyId: null,
    acceptedBy: null,
    acceptedAt: null,
    noteId: null,
    notePendingError: null,
    revision: '1',
    scopeProjectIds: [],
    recipientUserIds: [],
    claimId: null,
    authorUserId: userId,
    authorSession: 'posting-session',
    ackRequired: true,
    ackDeadline: new Date(clock + 30_000).toISOString(),
  }
  db()
    .query(
      'INSERT INTO hosted_board_message_cache(id,kind,thread_root_id,revision,payload) VALUES (?,?,?,?,?)',
    )
    .run(message.id, message.kind, null, message.revision, JSON.stringify(message))
  const client = {
    ...createMemoryRecordApiClient(),
    putBoardReceipt: async (
      input: Parameters<ReturnType<typeof createMemoryRecordApiClient>['putBoardReceipt']>[0],
    ) => ({
      messageId: input.messageId,
      readerUserId: userId,
      readerSession: input.readerSession,
      audienceAtPosting: input.audienceAtPosting,
      deliveredAt: null,
      acknowledgedAt: new Date(clock + 1).toISOString(),
      successor: false,
    }),
  }
  // The session already holds a delivered, unacknowledged receipt, as in the reported incident.
  db()
    .query(
      `INSERT INTO hosted_board_receipt_cache
       (record_id,message_id,reader_session,audience_at_posting,delivered_at,acknowledged_at,pending_sync)
       VALUES ('01990000-0000-7000-8000-000000001805',?,?,1,?,NULL,0)`,
    )
    .run(message.id, session, new Date(clock - 500).toISOString())

  await boardAcknowledge(message.id, {
    env: { CLAUDE_CODE_SESSION_ID: session, BOTTEGA_RECORD_API_URL: 'https://record.test' },
    client,
  })
  for (const outcome of ['success', 'failed: hosted board refresh budget spent']) {
    setMeta.run('board_hosted_refresh_outcome', outcome)
    const pending = await pendingBoardDelivery({
      session,
      budgetMs: 0,
      clock: clock + 2,
      refresh: async () => ({ status: 'success', applied: 0 }),
    })
    expect(pending.delivery).toEqual([])
    expect(pending.pendingAcknowledgements).toEqual([])
  }
})

test('hosted status never counts the notice author as unacknowledged', async () => {
  const authorUserId = newRecordId()
  const message = {
    id: newRecordId(),
    kind: 'notice',
    purpose: 'standing' as const,
    threadRootId: null,
    title: 'Standing notice',
    body: 'body',
    audience: 'architects:all',
    origin: {
      kind: 'architect',
      session: 'posting-session',
      harness: 'claude-code',
      project: PLATFORM_SLUG,
      projectStored: true,
      runId: null,
    },
    senderTags: [],
    createdAt: '2026-10-15T13:53:00.000Z',
    expiresAt: '2026-10-16T13:53:00.000Z',
    withdrawnAt: null,
    state: 'open',
    acceptedReplyId: null,
    acceptedBy: null,
    acceptedAt: null,
    noteId: null,
    notePendingError: null,
    revision: '1',
    scopeProjectIds: [],
    recipientUserIds: [],
    claimId: null,
    authorUserId,
    authorSession: 'posting-session',
    ackRequired: true,
    ackDeadline: '2026-10-16T13:53:00.000Z',
  }
  const authorReceipt = {
    messageId: message.id,
    readerUserId: authorUserId,
    readerSession: 'posting-session',
    audienceAtPosting: true,
    deliveredAt: null,
    acknowledgedAt: null,
    successor: false,
  }
  const readerReceipt = {
    ...authorReceipt,
    readerUserId: newRecordId(),
    readerSession: 'other-reader',
  }
  db().query('INSERT INTO schema_meta(key,value) VALUES (?,?)').run(BOARD_HOSTED_ADOPTED_KEY, '1')
  const status = await boardStatus(message.id, {
    env: {
      CLAUDE_CODE_SESSION_ID: 'posting-session',
      BOTTEGA_RECORD_API_URL: 'https://record.test',
    },
    client: {
      ...createMemoryRecordApiClient(),
      getBoardStatus: async () => ({ message, receipts: [authorReceipt, readerReceipt] }),
    },
  })
  expect(status.unacknowledged).toEqual(['other-reader'])
})
