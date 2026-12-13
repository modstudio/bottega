import type { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { newRecordId } from '../../../shared/record/schema.ts'
import { migratedTestDatabase } from '../database/test-database.fixture.ts'
import type { HostedBoardMessage } from '../record/record-board-contract.ts'
import { BOARD_CACHE_OWNER_KEY } from './board-hosted-cache.ts'
import { createBoardRelay } from './board-relay.ts'
import type { BoardRelayDeliveryStatus } from './board-relay-delivery.ts'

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
  test(`relay handles ${status} by stamping only delivered`, async () => {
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

    expect(marks).toEqual(
      status === 'delivered'
        ? [{ session: 'reader', ids: [messages[0]!.id], deliveryPoint: 'socket-relay' }]
        : [],
    )
    database.close()
  })
}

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
  database.close()
})
