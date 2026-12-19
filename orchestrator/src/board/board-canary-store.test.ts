import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import type { HostedBoardMessage } from '../record/record-board-contract.ts'
import { newestHostedCanaryPostedAt } from './board-canary-store.ts'

function store(): Database {
  const database = new Database(':memory:')
  database.run(
    'CREATE TABLE hosted_board_message_cache(id TEXT PRIMARY KEY, payload TEXT NOT NULL)',
  )
  database.run(
    'CREATE TABLE hosted_board_message_tag_cache(message_id TEXT, kind TEXT, value TEXT, origin TEXT)',
  )
  return database
}

function cache(database: Database, id: string, createdAt: string, canary: boolean): void {
  database
    .query('INSERT INTO hosted_board_message_cache(id,payload) VALUES (?,?)')
    .run(id, JSON.stringify({ id, createdAt } as HostedBoardMessage))
  if (canary)
    database
      .query('INSERT INTO hosted_board_message_tag_cache VALUES (?,?,?,?)')
      .run(id, 'topic', 'canary', 'sender')
}

test('no canary in the cache gives null', () => {
  const database = store()
  cache(database, 'plain', '2026-12-18T12:00:00.000Z', false)
  expect(newestHostedCanaryPostedAt(database)).toBeNull()
})

test('the newest canary decides, ignoring a later message without the canary topic', () => {
  const database = store()
  cache(database, 'first', '2026-12-18T10:00:00.000Z', true)
  cache(database, 'second', '2026-12-18T11:00:00.000Z', true)
  cache(database, 'plain', '2026-12-18T12:00:00.000Z', false)
  expect(newestHostedCanaryPostedAt(database)).toBe('2026-12-18T11:00:00.000Z')
})
