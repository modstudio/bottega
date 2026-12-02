import { expect, test } from 'bun:test'
import { newRecordId } from '../../../shared/record-id.ts'
import { createMemoryRecordApiClient } from '../../test/fixtures/record-api.ts'
import { db } from '../database/db.ts'
import type { HostedBoardClaim, HostedBoardMessage } from '../record/record-board-contract.ts'
import { BOARD_CACHE_OWNER_KEY } from './board-hosted-cache.ts'
import { BOARD_HOSTED_ADOPTED_KEY } from './board-mode.ts'
import { pendingBoardDelivery } from './board-push-service.ts'

function cacheHostedTaskNotice(input: {
  task: string
  clock: number
  ackRequired?: boolean
  authorSession?: string
}): HostedBoardMessage {
  const database = db()
  database
    .query('INSERT OR IGNORE INTO project(record_id,name,path,settings) VALUES (?,?,?,?)')
    .run(newRecordId(), 'push-project', '/tmp/push-project', '{}')
  const project = database
    .query("SELECT record_id FROM project WHERE name='push-project'")
    .get() as { record_id: string }
  const authorSession = input.authorSession ?? 'hosted-task-author'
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
      session: authorSession,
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
    authorSession,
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
test('hosted pending acknowledgements address only acknowledgement candidates', async () => {
  const clock = Date.parse('2026-10-31T12:05:00.000Z')
  const reader = 'hosted-task-bulk-reader'
  const task = 'DEV-BULK'
  const database = db()
  adoptHostedTaskCache()
  for (let index = 0; index < 100; index++) {
    cacheHostedTaskNotice({ task, clock })
    cacheHostedTaskNotice({ task, clock, ackRequired: true, authorSession: reader })
  }
  const candidate = cacheHostedTaskNotice({ task, clock, ackRequired: true })
  database
    .query(
      `INSERT INTO presence(session_id,harness,role,machine,project,project_record_id,cwd,current_task_key,first_seen,last_seen)
       VALUES (?,'claude-code','architect','test','push-project',(SELECT record_id FROM project WHERE name='push-project'),'/tmp',NULL,?,?)`,
    )
    .run(reader, new Date(clock - 1_000).toISOString(), new Date(clock + 1).toISOString())
  const client = {
    ...createMemoryRecordApiClient(),
    listBoardClaims: async () => ({
      claims: [hostedTaskClaim(reader, task, clock)],
      nextCursor: null,
    }),
  }
  let claimContextCacheLoads = 0
  const query = database.query.bind(database)
  Object.defineProperty(database, 'query', {
    configurable: true,
    value: (sql: string) => {
      if (
        sql.includes('FROM hosted_board_message_cache message') &&
        sql.includes('LEFT JOIN hosted_board_receipt_cache receipt')
      )
        claimContextCacheLoads++
      return query(sql)
    },
  })

  let pending: Awaited<ReturnType<typeof pendingBoardDelivery>>
  try {
    pending = await pendingBoardDelivery({
      session: reader,
      budgetMs: 0,
      clock: clock + 1,
      database,
      refresh: async () => ({ status: 'success' as const, applied: 0 }),
      client,
    })
  } finally {
    Object.defineProperty(database, 'query', { configurable: true, value: query })
  }

  const candidateCount = 1
  const unrelatedCacheLoadAllowance = 1
  expect(pending.pendingAcknowledgements.map((item) => item.id)).toEqual([candidate.id])
  expect(claimContextCacheLoads).toBeGreaterThanOrEqual(candidateCount)
  expect(claimContextCacheLoads).toBeLessThanOrEqual(candidateCount + unrelatedCacheLoadAllowance)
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
