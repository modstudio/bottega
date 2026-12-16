import { beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { db } from '../database/db.ts'
import { fixtureProjectRecordId } from '../database/test-database.fixture.ts'
import {
  livePresenceSessions,
  type PresenceFacts,
  syncBoardPresence,
} from './board-presence-sync.ts'

beforeEach(() => fixtureProjectRecordId(db()))

const insideProject = resolve(import.meta.dir, '../../..')
const alive: PresenceFacts = { pidAlive: () => true, socketExists: () => true }
const entry = (overrides: Record<string, unknown> = {}) => ({
  sessionId: 'presence-sync-a',
  messagingSocketPath: '/tmp/a.sock',
  pid: 4242,
  procStart: '1',
  kind: 'interactive',
  cwd: insideProject,
  startedAt: Date.parse('2026-12-16T01:00:00.000Z'),
  ...overrides,
})

function registryDirectory(entries: Record<string, unknown>[]): string {
  const root = mkdtempSync(join(tmpdir(), 'board-presence-sync-'))
  const directory = join(root, 'sessions')
  mkdirSync(directory)
  entries.forEach((value, index) => {
    writeFileSync(join(directory, `${index}.json`), JSON.stringify(value))
  })
  writeFileSync(join(directory, 'broken.json'), '{not json')
  return directory
}

function registerProject() {
  db()
    .query(
      `INSERT OR IGNORE INTO project(record_id,name,path,settings)
       VALUES (lower(hex(randomblob(4))) || char(45) || lower(hex(randomblob(2))) || char(45,55) || substr(lower(hex(randomblob(2))),2) || char(45,56) || substr(lower(hex(randomblob(2))),2) || char(45) || lower(hex(randomblob(6))),'presence-sync-fixture',?,'{}')`,
    )
    .run(insideProject)
}

const seen = (session: string) =>
  db().query('SELECT first_seen,last_seen FROM presence WHERE session_id=?').get(session)

test('only a live interactive session with a socket and a start is returned', () => {
  const good = entry()
  expect(livePresenceSessions([good], alive)).toEqual([
    { sessionId: 'presence-sync-a', cwd: insideProject, startedAt: good.startedAt },
  ])
  expect(livePresenceSessions([good], { ...alive, pidAlive: () => false })).toEqual([])
  expect(livePresenceSessions([good], { ...alive, socketExists: () => false })).toEqual([])
  expect(livePresenceSessions([entry({ kind: 'background' })], alive)).toEqual([])
  expect(livePresenceSessions([entry({ kind: undefined })], alive)).toEqual([])
  expect(livePresenceSessions([entry({ startedAt: 'yesterday' })], alive)).toEqual([])
  expect(livePresenceSessions([entry({ cwd: undefined })], alive)).toEqual([])
  expect(livePresenceSessions([null, 'x', {}, entry({ pid: 'a' })], alive)).toEqual([])
})

test('a session no hook saw gets its registry start, and a second cycle moves only last_seen', () => {
  registerProject()
  const startedAt = Date.parse('2026-12-16T01:00:00.000Z')
  const sessionsDirectory = registryDirectory([entry({ sessionId: 'presence-sync-b', startedAt })])
  try {
    const first = Date.parse('2026-12-16T02:00:00.000Z')
    expect(syncBoardPresence({ sessionsDirectory, facts: alive, now: () => first })).toBe(1)
    expect(seen('presence-sync-b')).toEqual({
      first_seen: '2026-12-16T01:00:00.000Z',
      last_seen: '2026-12-16T02:00:00.000Z',
    })
    const second = Date.parse('2026-12-16T02:05:00.000Z')
    syncBoardPresence({ sessionsDirectory, facts: alive, now: () => second })
    expect(seen('presence-sync-b')).toEqual({
      first_seen: '2026-12-16T01:00:00.000Z',
      last_seen: '2026-12-16T02:05:00.000Z',
    })
  } finally {
    rmSync(join(sessionsDirectory, '..'), { recursive: true, force: true })
  }
})

test('a session outside every project or failing is skipped and the rest are still recorded', () => {
  registerProject()
  const sessionsDirectory = registryDirectory([
    entry({ sessionId: 'presence-sync-outside', cwd: '/nonexistent/elsewhere' }),
    entry({ sessionId: 'presence-sync-bad-start', startedAt: 1e20 }),
    entry({ sessionId: 'presence-sync-c' }),
  ])
  try {
    expect(syncBoardPresence({ sessionsDirectory, facts: alive })).toBe(1)
    expect(seen('presence-sync-outside')).toBeNull()
    expect(seen('presence-sync-bad-start')).toBeNull()
    expect(seen('presence-sync-c')).not.toBeNull()
  } finally {
    rmSync(join(sessionsDirectory, '..'), { recursive: true, force: true })
  }
})

test('a missing registry directory records nothing', () => {
  expect(syncBoardPresence({ sessionsDirectory: '/nonexistent/sessions', facts: alive })).toBe(0)
})
