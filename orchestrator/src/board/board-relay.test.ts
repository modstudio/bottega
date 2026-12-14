import type { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { newRecordId } from '../../../shared/record/schema.ts'
import { migratedTestDatabase } from '../database/test-database.fixture.ts'
import type { HostedBoardMessage } from '../record/record-board-contract.ts'
import { BOARD_CACHE_OWNER_KEY } from './board-hosted-cache.ts'
import { createBoardRelay } from './board-relay.ts'
import { reapBoardRelayAttempts } from './board-relay-attempt-store.ts'
import type { BoardRelayDeliveryStatus } from './board-relay-delivery.ts'
import { BOARD_CONTEXT_LINE } from './board-render.ts'

const clock = Date.parse('2026-12-13T04:00:00.000Z')
const userId = '01990000-0000-7000-8000-000000000001'

function message(session: string): HostedBoardMessage {
  return {
    id: newRecordId(),
    kind: 'notice',
    purpose: 'request',
    threadRootId: null,
    title: 'Relay request',
    body: `request for ${session}`,
    audience: `session:${session}`,
    origin: {
      kind: 'architect',
      session: 'author',
      harness: 'claude',
      project: 'relay-project',
      projectStored: true,
      runId: null,
    },
    senderTags: [],
    createdAt: new Date(clock - 1_000).toISOString(),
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
    authorSession: 'author',
    ackRequired: true,
    ackDeadline: null,
  }
}

function fixture(sessions = ['reader']): { database: Database; messages: HostedBoardMessage[] } {
  const database = migratedTestDatabase()
  const projectId = newRecordId()
  database
    .query('INSERT INTO project(record_id,name,path,settings) VALUES (?,?,?,?)')
    .run(projectId, 'relay-project', process.cwd(), '{}')
  database
    .query('INSERT INTO schema_meta(key,value) VALUES (?,?),(?,?)')
    .run(BOARD_CACHE_OWNER_KEY, userId, 'board_hosted_signed_in_user', userId)
  const putPresence = database.query(
    `INSERT INTO presence
     (session_id,harness,role,machine,project,project_record_id,cwd,first_seen,last_seen)
     VALUES (?,'claude','architect','machine','relay-project',?,'/tmp',?,?)`,
  )
  const putMessage = database.query(
    'INSERT INTO hosted_board_message_cache(id,kind,thread_root_id,revision,payload) VALUES (?,?,?,?,?)',
  )
  const messages = sessions.map((session) => message(session))
  for (const [index, session] of sessions.entries()) {
    putPresence.run(
      session,
      projectId,
      new Date(clock - 2_000 - index).toISOString(),
      new Date(clock).toISOString(),
    )
    const cached = messages[index]!
    putMessage.run(cached.id, cached.kind, null, cached.revision, JSON.stringify(cached))
  }
  return { database, messages }
}

for (const status of [
  'delivered',
  'held',
  'denied',
  'expired',
  'no-status',
  'socket-error',
] as const satisfies readonly BoardRelayDeliveryStatus[]) {
  test(`relay handles ${status} with the delivery policy`, async () => {
    const { database, messages } = fixture()
    const marks: Array<{ session: string; ids: string[]; deliveryPoint?: string }> = []
    const relay = createBoardRelay({
      database,
      clock: () => clock,
      delivery: { deliver: async () => status },
      markDelivered: async (input) => {
        marks.push({
          session: input.session,
          ids: input.ids,
          deliveryPoint: input.deliveryPoint,
        })
      },
    })

    await relay.afterSuccessfulPull()

    expect(
      database
        .query(
          `SELECT reader_session AS reader,message_record_id AS messageId,status
           FROM board_relay_attempt`,
        )
        .all(),
    ).toEqual([{ reader: 'reader', messageId: messages[0]!.id, status }])
    expect(marks).toEqual(
      status === 'delivered' || status === 'no-status'
        ? [{ session: 'reader', ids: [messages[0]!.id], deliveryPoint: 'socket-relay' }]
        : [],
    )
    database.close()
  })
}

test('relay delivery carries the board context line exactly once', async () => {
  const { database } = fixture()
  let deliveredNotice = ''
  const relay = createBoardRelay({
    database,
    clock: () => clock,
    delivery: {
      deliver: async ({ notice }) => {
        deliveredNotice = notice
        return 'held'
      },
    },
  })

  await relay.afterSuccessfulPull()

  expect(deliveredNotice.split(BOARD_CONTEXT_LINE)).toHaveLength(2)
  database.close()
})

test('a message already relayed for a reader is not sent again on the next pull', async () => {
  const { database } = fixture()
  let deliveries = 0
  const relay = createBoardRelay({
    database,
    clock: () => clock,
    delivery: {
      deliver: async () => {
        deliveries += 1
        return 'held'
      },
    },
  })

  await relay.afterSuccessfulPull()
  await relay.afterSuccessfulPull()

  expect(deliveries).toBe(1)
  database.close()
})

test('a delivery exception for one reader does not stop the remaining readers', async () => {
  const { database } = fixture(['reader-a', 'reader-b'])
  const delivered: string[] = []
  const relay = createBoardRelay({
    database,
    clock: () => clock,
    delivery: {
      deliver: async ({ session }) => {
        if (session === 'reader-a') throw new Error('fixture failure')
        delivered.push(session)
        return 'held'
      },
    },
  })

  await relay.afterSuccessfulPull()

  expect(delivered).toEqual(['reader-b'])
  expect(
    database.query('SELECT reader_session AS reader,status FROM board_relay_attempt').all(),
  ).toEqual([
    { reader: 'reader-a', status: 'socket-error' },
    { reader: 'reader-b', status: 'held' },
  ])
  database.close()
})

test('an attempt-write failure does not stop delivered stamping', async () => {
  const { database, messages } = fixture()
  const marks: Array<{ emissionId?: string; ids: string[] }> = []
  const relay = createBoardRelay({
    database,
    clock: () => clock,
    delivery: { deliver: async () => 'delivered' },
    recordAttempt: () => {
      throw new Error('fixture write failure')
    },
    markDelivered: async ({ emissionId, ids }) => {
      marks.push({ emissionId, ids })
    },
  })

  await relay.afterSuccessfulPull()

  expect(marks).toHaveLength(1)
  expect(marks[0]!.ids).toEqual([messages[0]!.id])
  expect(database.query('SELECT COUNT(*) count FROM board_relay_attempt').get()).toEqual({
    count: 0,
  })
  expect(database.query('SELECT COUNT(*) count FROM board_reach_recording_failure').get()).toEqual({
    count: 0,
  })
  database.close()
})

test('a no-status burst records and stamps every message under the same emission', async () => {
  const { database, messages } = fixture()
  const second = message('reader')
  database
    .query(
      'INSERT INTO hosted_board_message_cache(id,kind,thread_root_id,revision,payload) VALUES (?,?,?,?,?)',
    )
    .run(second.id, second.kind, null, second.revision, JSON.stringify(second))
  messages.push(second)
  const marks: Array<{ emissionId?: string; ids: string[] }> = []
  const relay = createBoardRelay({
    database,
    clock: () => clock,
    delivery: { deliver: async () => 'no-status' },
    markDelivered: async ({ emissionId, ids }) => {
      marks.push({ emissionId, ids })
    },
  })

  await relay.afterSuccessfulPull()

  const attempts = database
    .query(
      `SELECT emission_id AS emission,message_record_id AS messageId,status
       FROM board_relay_attempt ORDER BY message_record_id`,
    )
    .all() as Array<{ emission: string; messageId: string; status: string }>
  expect(attempts).toHaveLength(2)
  expect(new Set(attempts.map(({ emission }) => emission)).size).toBe(1)
  expect(attempts.map(({ messageId }) => messageId).sort()).toEqual(
    messages.map(({ id }) => id).sort(),
  )
  expect(attempts.map(({ status }) => status)).toEqual(['no-status', 'no-status'])
  expect(marks).toHaveLength(1)
  expect(marks[0]!.emissionId).toBe(attempts[0]!.emission)
  expect(marks[0]!.ids.sort()).toEqual(messages.map(({ id }) => id).sort())
  database.close()
})

test('relay attempt reaping uses the board reach journal retention', () => {
  const { database, messages } = fixture()
  const insert = database.query(
    `INSERT INTO board_relay_attempt
     (record_id,emission_id,reader_session,message_source,message_record_id,status,recorded_at)
     VALUES (?,?,?,?,?,'held',?)`,
  )
  insert.run(
    newRecordId(),
    newRecordId(),
    'reader',
    'hosted',
    messages[0]!.id,
    new Date(clock - 31 * 24 * 60 * 60 * 1_000).toISOString(),
  )
  insert.run(
    newRecordId(),
    newRecordId(),
    'reader',
    'hosted',
    messages[0]!.id,
    new Date(clock - 29 * 24 * 60 * 60 * 1_000).toISOString(),
  )

  expect(reapBoardRelayAttempts(clock, database)).toBe(1)
  expect(database.query('SELECT COUNT(*) count FROM board_relay_attempt').get()).toEqual({
    count: 1,
  })
  database.close()
})
