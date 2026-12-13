import { Database } from 'bun:sqlite'
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { resolve } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { newRecordId } from '../../../shared/record/schema.ts'
import { SESSION_LIVE_MS } from '../../../shared/session-liveness.ts'
import {
  createMemoryRecordApiClient,
  installRecordApiClient,
} from '../../test/fixtures/record-api.ts'
import { BOARD_CACHE_OWNER_KEY } from '../board/board-hosted-cache.ts'
import { BOARD_HOSTED_ADOPTED_KEY } from '../board/board-mode.ts'
import { claimPushNotices, postNotice } from '../board/board-service.ts'
import { renderBoardReplyDelivery } from '../board/board-thread-render.ts'
import { BOARD_CONTEXT_LINE } from '../board/board-render.ts'
import { askQuestion, replyToThread } from '../board/board-thread-service.ts'
import { DB_PATH, db } from '../database/db.ts'
import { projectAt } from '../project/projects.ts'
import type { HostedBoardClaim, HostedBoardMessage } from '../record/record-board-contract.ts'
import { HOSTED_METRICS_INTERVAL_MS } from './monitor-hosted-pressure.ts'
import {
  claimMonitorNoticesForCommand,
  markMonitorNoticesDeliveredWithHosted,
} from './monitor-notices.ts'
import type { MonitorNotice } from './monitor-types.ts'

const createdAt = new Date(Date.now() - 1_000).toISOString()

beforeEach(() => {
  process.env.BOTTEGA_RECORD_API_URL = 'https://record.test'
})
afterEach(() => {
  installRecordApiClient(null)
  delete process.env.BOTTEGA_RECORD_API_URL
  delete process.env.BOTTEGA_FLY_METRICS_TOKEN
})

function adoptedMonitorCache() {
  const userId = newRecordId()
  db()
    .query('INSERT INTO schema_meta(key,value) VALUES (?,?),(?,?),(?,?)')
    .run(
      BOARD_HOSTED_ADOPTED_KEY,
      '1',
      BOARD_CACHE_OWNER_KEY,
      userId,
      'board_hosted_signed_in_user',
      userId,
    )
  return userId
}

function cacheMonitorMessage(input: {
  audience: string
  clock: number
  userId: string
  ackRequired?: boolean
}): HostedBoardMessage {
  db()
    .query('INSERT OR IGNORE INTO project(record_id,name,path,settings) VALUES (?,?,?,?)')
    .run(newRecordId(), 'monitor-project', '/tmp/monitor-project', '{}')
  const project = db()
    .query("SELECT record_id FROM project WHERE name='monitor-project'")
    .get() as { record_id: string }
  const message: HostedBoardMessage = {
    id: newRecordId(),
    kind: 'notice',
    threadRootId: null,
    title: `Monitor ${input.audience}`,
    body: 'Hosted monitor body.',
    audience: input.audience,
    origin: {
      kind: 'architect',
      session: 'monitor-task-author',
      harness: 'claude-code',
      project: 'monitor-project',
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
    authorUserId: input.userId,
    authorSession: 'monitor-task-author',
    ackRequired: input.ackRequired ?? false,
    ackDeadline: input.ackRequired ? new Date(input.clock + 30_000).toISOString() : null,
  }
  db()
    .query(
      'INSERT INTO hosted_board_message_cache(id,kind,thread_root_id,revision,payload) VALUES (?,?,?,?,?)',
    )
    .run(message.id, message.kind, null, message.revision, JSON.stringify(message))
  return message
}

function monitorTaskClaim(reader: string, clock: number): HostedBoardClaim {
  return {
    id: newRecordId(),
    project: 'monitor-project',
    subject: { kind: 'task', value: 'DEV-MONITOR' },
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

test('monitor withholds a timed-out task notice, delivers ordinary work, then retries the task', async () => {
  const clock = Date.now() - 1_000
  const reader = 'monitor-task-reader'
  const userId = adoptedMonitorCache()
  const task = cacheMonitorMessage({ audience: 'task:DEV-MONITOR', clock, userId })
  const ordinary = cacheMonitorMessage({ audience: `session:${reader}`, clock: clock + 1, userId })
  db()
    .query(
      `INSERT INTO presence(session_id,harness,role,machine,project,project_record_id,cwd,current_task_key,first_seen,last_seen)
       VALUES (?,'claude-code','architect','test','monitor-project',(SELECT record_id FROM project WHERE name='monitor-project'),'/tmp',NULL,?,?)`,
    )
    .run(reader, new Date(clock - 1_000).toISOString(), new Date(clock + 2).toISOString())
  let succeed = false
  let calls = 0
  installRecordApiClient({
    ...createMemoryRecordApiClient(),
    listBoardClaims: async () => {
      calls++
      if (!succeed) return await new Promise<never>(() => {})
      return { claims: [monitorTaskClaim(reader, clock)], nextCursor: null }
    },
  })

  const timedOut = await claimMonitorNoticesForCommand(reader, { skipBoardRefresh: true })
  expect(calls).toBe(1)
  expect(timedOut.notices.map((notice) => notice.noticeId)).toEqual([`board:${ordinary.id}`])
  expect(timedOut.warning).toContain(
    'Task-audience board delivery was withheld because hosted claims could not be read:',
  )
  await markMonitorNoticesDeliveredWithHosted(
    reader,
    timedOut.notices.map((notice) => notice.noticeId),
  )

  succeed = true
  const retried = await claimMonitorNoticesForCommand(reader, { skipBoardRefresh: true })
  expect(calls).toBe(2)
  expect(retried.notices.map((notice) => notice.noticeId)).toEqual([`board:${task.id}`])
})

test('monitor makes no claim read without a pending task-audience message', async () => {
  const clock = Date.now()
  const reader = 'monitor-complete-task-reader'
  const userId = adoptedMonitorCache()
  let calls = 0
  installRecordApiClient({
    ...createMemoryRecordApiClient(),
    listBoardClaims: async () => {
      calls++
      return { claims: [], nextCursor: null }
    },
  })

  await claimMonitorNoticesForCommand(reader, { skipBoardRefresh: true })
  expect(calls).toBe(0)

  const completed = cacheMonitorMessage({
    audience: 'task:DEV-MONITOR',
    clock,
    userId,
    ackRequired: true,
  })
  db()
    .query(
      `INSERT INTO hosted_board_receipt_cache
       (record_id,message_id,reader_session,audience_at_posting,delivered_at,acknowledged_at,pending_sync)
       VALUES (?,?,?,1,?,?,0)`,
    )
    .run(
      newRecordId(),
      completed.id,
      reader,
      new Date(clock).toISOString(),
      new Date(clock).toISOString(),
    )

  await claimMonitorNoticesForCommand(reader, { skipBoardRefresh: true })
  expect(calls).toBe(0)
})

test('heartbeat delivery emits hosted instead of differing local rows', async () => {
  const session = 'monitor-hosted-reader'
  const userId = newRecordId()
  db()
    .query('INSERT INTO schema_meta(key,value) VALUES (?,?)')
    .run('board_hosted_signed_in_user', userId)
  db().query('INSERT INTO schema_meta(key,value) VALUES (?,?)').run(BOARD_CACHE_OWNER_KEY, userId)
  db()
    .query(
      `INSERT INTO presence(session_id,harness,role,machine,project,project_record_id,cwd,current_task_key,first_seen,last_seen)
       VALUES (?,'claude','architect','machine','monitor-project',(SELECT record_id FROM project WHERE name='monitor-project'),'/tmp',NULL,?,?)`,
    )
    .run(session, '2026-10-05T11:00:00.000Z', new Date().toISOString())
  const local = postNotice(
    {
      audience: `session:${session}`,
      title: 'Local interrupt',
      body: 'local monitor body',
      ackRequired: false,
    },
    { BOTTEGA_RECORD_API_URL: 'https://record.test' },
    Date.parse(createdAt),
  )
  db().query('INSERT INTO schema_meta(key,value) VALUES (?,?)').run(BOARD_HOSTED_ADOPTED_KEY, '1')
  const hosted: HostedBoardMessage = {
    id: newRecordId(),
    kind: 'notice',
    threadRootId: null,
    title: 'Hosted interrupt',
    body: 'hosted monitor body',
    audience: `session:${session}`,
    origin: {
      kind: 'operator',
      session: null,
      harness: null,
      project: 'monitor-project',
      runId: null,
    },
    senderTags: [],
    createdAt,
    expiresAt: '2099-01-01T00:00:00.000Z',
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
    authorSession: null,
    ackRequired: false,
    ackDeadline: null,
  }
  db()
    .query(
      'INSERT INTO hosted_board_message_cache(id,kind,thread_root_id,revision,payload) VALUES (?,?,?,?,?)',
    )
    .run(hosted.id, hosted.kind, null, hosted.revision, JSON.stringify(hosted))
  installRecordApiClient({
    ...createMemoryRecordApiClient(),
    listBoardChanges: async () => ({ userId, items: [], highestRevision: null }),
    putBoardReceipt: async () => {
      throw new Error('receipt offline')
    },
  })
  const delivery = await claimMonitorNoticesForCommand(session, { skipBoardRefresh: false })
  expect(delivery.notices.map((row) => row.noticeId)).toEqual([`board:${hosted.id}`])
  expect(delivery.notices.map((row) => row.noticeId)).not.toContain(`board:${local.number}`)
  expect(delivery.warning).toBeNull()
  await markMonitorNoticesDeliveredWithHosted(
    session,
    delivery.notices.map((row) => row.noticeId),
  )
  const storedFailure = await claimMonitorNoticesForCommand(session, { skipBoardRefresh: true })
  expect(storedFailure.notices).toEqual([])
  expect(storedFailure.warning).toBeNull()
  const measured = db()
    .query(
      `SELECT delivery_point,COUNT(DISTINCT emission_id) emissions,COUNT(*) messages
       FROM board_reach_delivery GROUP BY delivery_point`,
    )
    .get()
  expect(measured).toEqual({ delivery_point: 'heartbeat-monitor', emissions: 1, messages: 1 })
  const repeatedFailure = await claimMonitorNoticesForCommand(session, {
    skipBoardRefresh: false,
  })
  expect(repeatedFailure.notices).toEqual([])
  expect(repeatedFailure.warning).toBeNull()
  const verified = await claimMonitorNoticesForCommand(session, { skipBoardRefresh: false })
  expect(verified.notices).toEqual([])
  expect(db().query('SELECT COUNT(*) count FROM board_reach_delivery').get()).toEqual({ count: 1 })
  expect(verified.warning).toBeNull()
})

test('notice claim is read-only and hosted refresh is an explicit write step', async () => {
  const session = 'monitor-refresh-reader'
  db().query('INSERT INTO schema_meta(key,value) VALUES (?,?)').run(BOARD_HOSTED_ADOPTED_KEY, '1')
  db()
    .query(
      `INSERT INTO presence(session_id,harness,role,machine,project,project_record_id,cwd,current_task_key,first_seen,last_seen)
       VALUES (?,'claude','architect','machine','monitor-project',(SELECT record_id FROM project WHERE name='monitor-project'),'/tmp',NULL,?,?)`,
    )
    .run(session, '2026-10-05T11:00:00.000Z', new Date().toISOString())
  let changesCalls = 0
  installRecordApiClient({
    ...createMemoryRecordApiClient(),
    listBoardChanges: async () => {
      changesCalls++
      return { userId: newRecordId(), items: [], highestRevision: null }
    },
  })
  await claimMonitorNoticesForCommand(session, { skipBoardRefresh: true })
  expect(changesCalls).toBe(0)
  await claimMonitorNoticesForCommand(session, { skipBoardRefresh: false })
  expect(changesCalls).toBe(1)
})

test('notice claim succeeds while another connection holds the store writer', async () => {
  const session = 'monitor-reader-during-writer'
  db()
    .query(
      `INSERT INTO presence(session_id,harness,role,machine,project,project_record_id,cwd,current_task_key,first_seen,last_seen)
       VALUES (?,'claude','architect','machine','monitor-project',(SELECT record_id FROM project WHERE name='monitor-project'),'/tmp',NULL,?,?)`,
    )
    .run(session, '2026-10-05T11:00:00.000Z', new Date().toISOString())
  const local = postNotice(
    {
      audience: `session:${session}`,
      title: 'Available during writer',
      body: 'read-only claim body',
      ackRequired: false,
    },
    {},
    Date.now(),
  )
  const writer = new Database(DB_PATH, { readwrite: true })
  writer.exec('BEGIN IMMEDIATE')
  try {
    const delivery = await claimMonitorNoticesForCommand(session, { skipBoardRefresh: true })
    expect(delivery.notices.map((notice) => notice.noticeId)).toContain(`board:${local.number}`)
  } finally {
    writer.exec('ROLLBACK')
    writer.close()
  }
})

test('notice claim runs hosted pressure only on a board-refresh tick', async () => {
  const session = 'monitor-hosted-pressure-due'
  db()
    .query(
      `INSERT INTO presence(session_id,harness,role,machine,project,project_record_id,cwd,current_task_key,first_seen,last_seen)
       VALUES (?,'claude','architect','machine','monitor-project',(SELECT record_id FROM project WHERE name='monitor-project'),'/tmp',NULL,?,?)`,
    )
    .run(session, '2026-10-05T11:00:00.000Z', new Date().toISOString())
  const local = postNotice(
    {
      audience: `session:${session}`,
      title: 'Available after hosted pressure check',
      body: 'hosted pressure check body',
      ackRequired: false,
    },
    {},
    Date.now(),
  )
  process.env.BOTTEGA_FLY_METRICS_TOKEN = 'token'
  let stealFetchCalls = 0
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (input) => {
    const url = input instanceof URL ? input : new URL(String(input))
    if (url.searchParams.get('query')?.includes('mode="steal"')) stealFetchCalls++
    return new Response(
      JSON.stringify({ status: 'success', data: { result: [{ value: [0, '0'] }] } }),
      { status: 200 },
    )
  }) as typeof globalThis.fetch
  try {
    const delivery = await claimMonitorNoticesForCommand(session, { skipBoardRefresh: true })
    expect(delivery.notices.map((notice) => notice.noticeId)).toContain(`board:${local.number}`)
    expect(stealFetchCalls).toBe(0)
    expect(
      db().query('SELECT checked_at FROM hosted_pressure_cache WHERE singleton=1').get(),
    ).toBeNull()

    await claimMonitorNoticesForCommand(session, { skipBoardRefresh: false })
    expect(stealFetchCalls).toBe(1)
    expect(
      db().query('SELECT checked_at FROM hosted_pressure_cache WHERE singleton=1').get(),
    ).toEqual({ checked_at: expect.any(String) })
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('notice delivery survives a failing hosted-pressure check on a refresh tick', async () => {
  const session = 'monitor-hosted-pressure-malformed'
  db()
    .query(
      `INSERT INTO presence(session_id,harness,role,machine,project,project_record_id,cwd,current_task_key,first_seen,last_seen)
         VALUES (?,'claude','architect','machine','monitor-project',(SELECT record_id FROM project WHERE name='monitor-project'),'/tmp',NULL,?,?)`,
    )
    .run(session, '2026-10-05T11:00:00.000Z', new Date().toISOString())
  const local = postNotice(
    {
      audience: `session:${session}`,
      title: 'Available with unreadable hosted-pressure cache',
      body: 'The local notice survives an unreadable hosted-pressure cache row.',
      ackRequired: false,
    },
    {},
    Date.now(),
  )
  const seededCheckedAt = new Date(Date.now() - HOSTED_METRICS_INTERVAL_MS - 1).toISOString()
  db()
    .query(
      `INSERT INTO hosted_pressure_cache(record_id,singleton,checked_at,state,last_sample,last_error)
       VALUES (?,1,?,'{',NULL,NULL)`,
    )
    .run(newRecordId(), seededCheckedAt)
  const delivery = await claimMonitorNoticesForCommand(session, { skipBoardRefresh: false })
  expect(delivery.notices.map((notice) => notice.noticeId)).toContain(`board:${local.number}`)
  expect(
    db().query('SELECT checked_at,state FROM hosted_pressure_cache WHERE singleton=1').get(),
  ).toEqual({ checked_at: seededCheckedAt, state: '{' })
}, 1_000)

test('read-only notice claim drops a candidate-only reply and defers it once held', async () => {
  const clock = Date.now()
  const postedAt = clock - SESSION_LIVE_MS - 60_000
  const replyAt = postedAt + 30_000
  const postingCwd = resolve(import.meta.dir, '../../..')
  db()
    .query(
      `INSERT INTO project(record_id,name,path,settings)
       VALUES (lower(hex(randomblob(4))) || char(45) || lower(hex(randomblob(2))) || char(45,55) || substr(lower(hex(randomblob(2))),2) || char(45,56) || substr(lower(hex(randomblob(2))),2) || char(45) || lower(hex(randomblob(6))),'monitor-successor-project',?,'{}')`,
    )
    .run(postingCwd)
  const project = projectAt(postingCwd)
  if (!project) throw new Error('monitor successor fixture project did not resolve')
  const insertArchitect = db().query(
    `INSERT INTO presence(session_id,harness,role,machine,project,project_record_id,cwd,current_task_key,first_seen,last_seen)
     VALUES (?,'claude-code','architect','test',?,?,?,NULL,?,?)`,
  )
  insertArchitect.run(
    'monitor-successor-author',
    project.name,
    project.recordId,
    postingCwd,
    new Date(postedAt - 1_000).toISOString(),
    new Date(postedAt).toISOString(),
  )
  const root = postNotice(
    {
      audience: 'session:monitor-successor-author',
      title: 'Successor report',
      body: 'The original session ended.',
      purpose: 'request',
    },
    { CLAUDE_CODE_SESSION_ID: 'monitor-successor-author' },
    postedAt,
    postingCwd,
  )
  db()
    .query('UPDATE presence SET last_seen=? WHERE session_id=?')
    .run(new Date(postedAt).toISOString(), 'monitor-successor-author')
  const reply = replyToThread(
    root.recordId,
    'The reply needs a successor.',
    {},
    replyAt,
    postingCwd,
  )
  insertArchitect.run(
    'monitor-successor-reader',
    project.name,
    project.recordId,
    postingCwd,
    new Date(replyAt + 1_000).toISOString(),
    new Date(clock).toISOString(),
  )
  const env = { CLAUDE_CODE_SESSION_ID: 'monitor-successor-reader' }
  expect(claimPushNotices(false, env, clock, db(), false).deferredReplySuccessorCount).toBe(0)
  db().exec('PRAGMA wal_checkpoint(PASSIVE)')

  const candidateDelivery = await claimMonitorNoticesForCommand('monitor-successor-reader', {
    skipBoardRefresh: true,
  })

  expect(candidateDelivery.notices.map((notice) => notice.noticeId)).not.toContain(
    `board:${reply.number}`,
  )
  expect(candidateDelivery.warning ?? '').not.toContain(`reply ${reply.recordId}`)
  expect(candidateDelivery.warning ?? '').not.toContain(
    `${PLATFORM_SLUG} board pending --session monitor-successor-reader`,
  )
  expect(
    db()
      .query('SELECT COUNT(*) count FROM board_receipt WHERE message_record_id=? AND successor=1')
      .get(reply.recordId),
  ).toEqual({ count: 0 })

  db()
    .query(
      `INSERT INTO board_receipt
       (message_record_id,reader_session,audience_at_posting,successor,delivered_at,acknowledged_at,record_id)
       VALUES (?,?,0,1,NULL,NULL,?)`,
    )
    .run(reply.recordId, 'monitor-successor-reader', newRecordId())
  expect(claimPushNotices(false, env, clock, db(), false).deferredReplySuccessorCount).toBe(1)

  const heldDelivery = await claimMonitorNoticesForCommand('monitor-successor-reader', {
    skipBoardRefresh: true,
  })

  expect(heldDelivery.notices.map((notice) => notice.noticeId)).not.toContain(
    `board:${reply.number}`,
  )
  expect(heldDelivery.warning).toContain(`"Successor report" (reply ${reply.recordId})`)
  expect(heldDelivery.warning).toContain('held, not lost')
  expect(heldDelivery.warning).toContain(
    `${PLATFORM_SLUG} board pending --session monitor-successor-reader`,
  )
})

test('heartbeat board notices use the shared reply delivery rendering', async () => {
  const clock = Date.now()
  const reader = 'monitor-reply-reader'
  const postingCwd = resolve(import.meta.dir, '../../..')
  db()
    .query(
      `INSERT INTO project(record_id,name,path,settings)
       VALUES (lower(hex(randomblob(4))) || char(45) || lower(hex(randomblob(2))) || char(45,55) || substr(lower(hex(randomblob(2))),2) || char(45,56) || substr(lower(hex(randomblob(2))),2) || char(45) || lower(hex(randomblob(6))),'monitor-project',?,'{}')`,
    )
    .run(postingCwd)
  for (const session of [reader, 'monitor-thread-author'])
    db()
      .query(
        `INSERT INTO presence(session_id,harness,role,machine,project,project_record_id,cwd,current_task_key,first_seen,last_seen)
         VALUES (?,'claude-code','architect','test','monitor-project',(SELECT record_id FROM project WHERE name='monitor-project'),'/tmp',NULL,?,?)`,
      )
      .run(session, new Date(clock - 1_000).toISOString(), new Date(clock).toISOString())
  const question = askQuestion(
    { audience: `session:${reader}`, title: 'Monitor thread', body: 'root body' },
    { CLAUDE_CODE_SESSION_ID: 'monitor-thread-author' },
    clock,
    postingCwd,
  )
  replyToThread(
    question.recordId,
    'reader participated',
    { CLAUDE_CODE_SESSION_ID: reader },
    clock + 1,
    postingCwd,
  )
  const reply = replyToThread(
    question.recordId,
    'reply body',
    { CLAUDE_CODE_SESSION_ID: 'monitor-thread-author' },
    clock + 2,
    postingCwd,
  )

  const delivery = await claimMonitorNoticesForCommand(reader, { skipBoardRefresh: true })
  const replyNotice = delivery.notices.find((notice) => notice.noticeId === `board:${reply.number}`)
  expect(replyNotice?.detail).toBe(
    `${BOARD_CONTEXT_LINE}\n\n${renderBoardReplyDelivery({
      id: reply.number,
      origin: 'architect monitor-thread-author (claude-code, monitor-project)',
      rootId: question.recordId,
      rootTitle: 'Monitor thread',
      body: 'reply body',
    })}`,
  )
  expect(replyNotice?.detail.split(BOARD_CONTEXT_LINE)).toHaveLength(2)
  expect(replyNotice?.detail).not.toContain('root body')
})

test('an unadopted mixed condition and local-board acknowledgement succeeds without a hosted call', async () => {
  const session = 'monitor-local-reader'
  db().query('DELETE FROM schema_meta WHERE key=?').run(BOARD_HOSTED_ADOPTED_KEY)
  db()
    .query(
      `INSERT INTO presence(session_id,harness,role,machine,project,project_record_id,cwd,current_task_key,first_seen,last_seen)
       VALUES (?,'claude','architect','machine','monitor-project',(SELECT record_id FROM project WHERE name='monitor-project'),'/tmp',NULL,?,?)`,
    )
    .run(session, '2026-10-05T11:00:00.000Z', new Date().toISOString())
  const invocation = (
    db()
      .query(
        `INSERT INTO monitor_invocation(record_id,started_at,finished_at,trigger,findings,errors)
         VALUES (?,?,?, 'invoked',1,0) RETURNING record_id`,
      )
      .get(newRecordId(), '2026-10-05T12:00:00.000Z', '2026-10-05T12:00:01.000Z') as {
      record_id: string
    }
  ).record_id
  const conditionRecordId = newRecordId()
  db()
    .query(
      `INSERT INTO monitor_condition
         (record_id,invocation_record_id,kind,subject,condition_since,age_ms,detail,action,owner_session_id)
         VALUES (?,?,'stale-run','run:7',?,1000,'detail','reported',?)`,
    )
    .run(conditionRecordId, invocation, '2026-10-05T11:59:59.000Z', session)
  const condition = (
    db().query('SELECT number FROM monitor_condition WHERE record_id=?').get(conditionRecordId) as {
      number: number
    }
  ).number
  const local = postNotice(
    {
      audience: `session:${session}`,
      title: 'Local interrupt',
      body: 'local monitor body',
      ackRequired: true,
      purpose: 'request',
    },
    {},
    Date.now(),
  )
  let hostedCalls = 0
  installRecordApiClient({
    ...createMemoryRecordApiClient(),
    putBoardReceipt: async () => {
      hostedCalls++
      throw new Error('must not call')
    },
  })

  await expect(
    markMonitorNoticesDeliveredWithHosted(
      session,
      [`condition:${condition}`, `board:${local.number}`, 'board:not-an-id'],
      new Date().toISOString(),
    ),
  ).resolves.toEqual({
    acknowledged: [`condition:${condition}`, `board:${local.number}`, 'board:not-an-id'],
    refused: [],
    boardIds: [String(local.number), 'not-an-id'],
  })
  expect(hostedCalls).toBe(0)
  expect(
    db().query('SELECT delivered_at FROM monitor_condition WHERE number=?').get(condition),
  ).toEqual({
    delivered_at: expect.any(String),
  })
  expect(
    db()
      .query(
        'SELECT delivered_at FROM board_receipt WHERE message_record_id=? AND reader_session=?',
      )
      .get(local.recordId, session),
  ).toEqual({ delivered_at: expect.any(String) })
})

test('one refused id is named while the rest of its batch is acknowledged', async () => {
  const session = 'monitor-partial-ack-reader'
  db().query('DELETE FROM schema_meta WHERE key=?').run(BOARD_HOSTED_ADOPTED_KEY)
  db()
    .query(
      `INSERT INTO presence(session_id,harness,role,machine,project,project_record_id,cwd,current_task_key,first_seen,last_seen)
       VALUES (?,'claude','architect','machine','monitor-project',(SELECT record_id FROM project WHERE name='monitor-project'),'/tmp',NULL,?,?)`,
    )
    .run(session, '2026-10-05T11:00:00.000Z', new Date().toISOString())
  const local = postNotice(
    {
      audience: `session:${session}`,
      title: 'Partial acknowledgement',
      body: 'partial ack body',
      ackRequired: false,
    },
    {},
    Date.now(),
  )
  let hostedCalls = 0
  installRecordApiClient({
    ...createMemoryRecordApiClient(),
    putBoardReceipt: async () => {
      hostedCalls++
      throw new Error('must not call')
    },
  })
  const landing = newRecordId()

  const acknowledgement = await markMonitorNoticesDeliveredWithHosted(
    session,
    [
      'condition:1',
      `landing:${landing}`,
      `board:${local.number}`,
      'landing:not-a-uuid',
      'condition:007',
      'not-a-source:1' as MonitorNotice['noticeId'],
    ],
    new Date().toISOString(),
  )

  expect(acknowledgement).toEqual({
    acknowledged: ['condition:1', `landing:${landing}`, `board:${local.number}`],
    refused: [
      { id: 'landing:not-a-uuid', reason: 'a landing id is a version-7 UUID' },
      { id: 'condition:007', reason: 'a condition id is a positive integer' },
      {
        id: 'not-a-source:1',
        reason: 'a notice id is <source>:<identifier> with source condition, landing or board',
      },
    ],
    boardIds: [String(local.number)],
  })
  expect(hostedCalls).toBe(0)
  expect(
    db()
      .query(
        'SELECT delivered_at FROM board_receipt WHERE message_record_id=? AND reader_session=?',
      )
      .get(local.recordId, session),
  ).toEqual({ delivered_at: expect.any(String) })
})
