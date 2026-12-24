import { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import { WRITE_REFUSAL_KEY_PREFIX } from '../../../shared/write-refusal-key.ts'
import {
  insertContention,
  insertSlowStatementContention,
  loadContentionWaits,
  summarizeContention,
} from './contention.ts'
import { db } from './db.ts'
import { migratedTestDatabase } from './test-database.fixture.ts'

describe('contention ledger', () => {
  test('write refusals are counted by code, apart from store contention', () => {
    const database = migratedTestDatabase()
    try {
      for (const code of ['note.prose', 'note.text-shape', 'note.text-shape'])
        insertContention(database, {
          resourceKind: 'store',
          resourceKey: `${WRITE_REFUSAL_KEY_PREFIX}${code}`,
          eventKind: 'refusal',
        })
      const summary = summarizeContention(database, '2000-01-01')
      expect(summary.resources.find((row) => row.kind === 'store')?.count).toBe(0)
      expect(summary.resources.find((row) => row.kind === 'write-gate-refusal')).toMatchObject({
        count: 3,
        topKeys: [
          { key: 'note.text-shape', count: 2 },
          { key: 'note.prose', count: 1 },
        ],
      })
    } finally {
      database.close()
    }
  })

  test('contention writes enqueue their record', () => {
    insertContention(db(), {
      resourceKind: 'cpu',
      resourceKey: 'fixture',
      eventKind: 'timeout',
      durationMs: 5,
    })
    expect(
      db()
        .query("SELECT resource_kind, event_kind FROM contention WHERE resource_key='fixture'")
        .get(),
    ).toEqual({ resource_kind: 'cpu', event_kind: 'timeout' })
    const outbox = db()
      .query<{ kind: string; payload: string }, []>(
        "SELECT kind,payload FROM outbox WHERE kind='contention' ORDER BY id DESC LIMIT 1",
      )
      .get()!
    expect(outbox.kind).toBe('contention')
    const row = db()
      .query<{ record_id: string }, []>(
        "SELECT record_id FROM contention WHERE resource_key='fixture'",
      )
      .get()!
    expect(row.record_id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    )
    expect(JSON.parse(outbox.payload)).toMatchObject({
      id: row.record_id,
      resourceKind: 'cpu',
      resourceKey: 'fixture',
      eventKind: 'timeout',
    })
  })

  test('wait rows use datetime semantics for both window bounds', () => {
    const database = migratedTestDatabase()
    try {
      const insert = database.query(
        `INSERT INTO contention
           (record_id,at,resource_kind,resource_key,event_kind,duration_ms)
         VALUES (?,?,?,?,?,?)`,
      )
      insert.run(
        '00000000-0000-7000-8000-000000000001',
        '2026-10-23 08:00:00',
        'cpu',
        'space-separated',
        'wait',
        25,
      )
      insert.run(
        '00000000-0000-7000-8000-000000000002',
        '2026-10-23T09:00:00.000Z',
        'cpu',
        'exclusive-end',
        'wait',
        50,
      )

      expect(
        loadContentionWaits(database, '2026-10-23T07:00:00.000Z', '2026-10-23T09:00:00.000Z'),
      ).toEqual([
        {
          at: '2026-10-23 08:00:00',
          resourceKind: 'cpu',
          resourceKey: 'space-separated',
          durationMs: 25,
          occurrences: 1,
        },
      ])
    } finally {
      database.close()
    }
  })
})

test('slow statements coalesce by session and UTC hour and enqueue once after closing', () => {
  const database = migratedTestDatabase()
  try {
    const firstHour = Date.parse('2026-10-23T08:15:00.000Z')
    insertSlowStatementContention(database, 'SELECT ?', 11, firstHour, 'session-a')
    insertSlowStatementContention(database, 'SELECT ?', 13, firstHour + 60_000, 'session-a')
    expect(
      database
        .query(
          `SELECT at,occurrences,duration_ms FROM contention WHERE cause='slow-statement' ORDER BY at`,
        )
        .all(),
    ).toEqual([{ at: '2026-10-23T08:00:00.000Z', occurrences: 2, duration_ms: 24 }])
    expect(
      database.query("SELECT COUNT(*) count FROM outbox WHERE kind='contention'").get(),
    ).toEqual({ count: 0 })

    insertSlowStatementContention(database, 'SELECT ?', 17, firstHour + 60 * 60_000, 'session-a')
    expect(
      database
        .query(
          `SELECT at,occurrences,duration_ms FROM contention WHERE cause='slow-statement' ORDER BY at`,
        )
        .all(),
    ).toEqual([
      { at: '2026-10-23T08:00:00.000Z', occurrences: 2, duration_ms: 24 },
      { at: '2026-10-23T09:00:00.000Z', occurrences: 1, duration_ms: 17 },
    ])
    expect(
      database.query("SELECT COUNT(*) count FROM outbox WHERE kind='contention'").get(),
    ).toEqual({ count: 1 })
    insertSlowStatementContention(
      database,
      'SELECT ?',
      19,
      firstHour + 60 * 60_000 + 1,
      'session-a',
    )
    expect(
      database.query("SELECT COUNT(*) count FROM outbox WHERE kind='contention'").get(),
    ).toEqual({ count: 1 })
  } finally {
    database.close()
  }
})

describe('one-shot contention writes honor the stale-schema invariant', () => {
  test('a busy_timeout-0 write after another process bumped user_version records nothing', () => {
    expect(db()).toBeDefined()
    const { tryWriteContention, DB_PATH: path } = require('./db.ts') as typeof import('./db.ts')
    const other = new Database(path, { readwrite: true, create: false })
    const before = (other.query('PRAGMA user_version').get() as { user_version: number })
      .user_version
    try {
      other.exec(`PRAGMA user_version = ${before + 1}`)
      tryWriteContention(
        {
          sessionId: 'stale-writer',
          resourceKind: 'lock',
          resourceKey: 'landing',
          eventKind: 'timeout',
          cause: 'stale schema probe',
        },
        { busyTimeoutMs: 0 },
      )
      expect(
        db().query("SELECT 1 FROM contention WHERE session_id='stale-writer'").get(),
      ).toBeNull()
      other.exec(`PRAGMA user_version = ${before}`)
      tryWriteContention(
        {
          sessionId: 'current-writer',
          resourceKind: 'lock',
          resourceKey: 'landing',
          eventKind: 'timeout',
          cause: 'current schema probe',
        },
        { busyTimeoutMs: 0 },
      )
      expect(
        db().query("SELECT 1 FROM contention WHERE session_id='current-writer'").get(),
      ).not.toBeNull()
    } finally {
      other.close()
    }
  })
})
