import { beforeEach, describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { PresenceFacts } from '../board/board-presence-sync.ts'
import { db } from '../database/db.ts'
import { fixtureProjectRecordId } from '../database/test-database.fixture.ts'
import {
  BOARD_PRESENCE_GRACE_MS,
  boardPresenceConditions,
  observeBoardPresence,
} from './monitor-board-presence.ts'

const now = Date.parse('2026-12-16T12:00:00.000Z')
const machine = 'mac-studio'
const old = now - BOARD_PRESENCE_GRACE_MS - 60_000
const session = (sessionId: string, startedAt: number, hasPresenceRow = false) => ({
  sessionId,
  startedAt,
  hasPresenceRow,
})

describe('board presence condition', () => {
  test('missing rows past the grace give one condition naming three ids', () => {
    const conditions = boardPresenceConditions(
      {
        machine,
        platform: 'linux',
        sessions: [
          session('s4', old + 3),
          session('s1', old),
          session('s3', old + 2),
          session('s2', old + 1),
          session('has-row', old, true),
        ],
      },
      now,
    )
    expect(conditions).toEqual([
      {
        kind: 'board-presence-missing',
        subject: 'machine:mac-studio',
        since: new Date(old).toISOString(),
        ageMs: now - old,
        detail: 'Board presence is missing for 4 live Claude session(s) on mac-studio: s1, s2, s3.',
        action: expect.stringContaining('systemctl --user restart'),
      },
    ])
  })

  test('sessions with rows, younger sessions and an empty list give none', () => {
    const facts = (sessions: ReturnType<typeof session>[]) => ({
      machine,
      platform: 'darwin' as const,
      sessions,
    })
    expect(boardPresenceConditions(facts([session('a', old, true)]), now)).toEqual([])
    expect(
      boardPresenceConditions(facts([session('a', now - BOARD_PRESENCE_GRACE_MS)]), now),
    ).toEqual([])
    expect(boardPresenceConditions(facts([]), now)).toEqual([])
  })
})

describe('observeBoardPresence', () => {
  beforeEach(() => fixtureProjectRecordId(db()))

  const inside = resolve(import.meta.dir, '../../..')
  const alive: PresenceFacts = { pidAlive: () => true, socketExists: () => true }
  const entry = (sessionId: string, overrides: Record<string, unknown> = {}) => ({
    sessionId,
    messagingSocketPath: `/tmp/${sessionId}.sock`,
    pid: 4242,
    procStart: '1',
    kind: 'interactive',
    cwd: inside,
    startedAt: old,
    ...overrides,
  })

  function directoryOf(entries: Record<string, unknown>[]): string {
    const root = mkdtempSync(join(tmpdir(), 'monitor-board-presence-'))
    const directory = join(root, 'sessions')
    mkdirSync(directory)
    entries.forEach((value, index) => {
      writeFileSync(join(directory, `${index}.json`), JSON.stringify(value))
    })
    return directory
  }

  function registerProject() {
    db()
      .query(
        `INSERT OR IGNORE INTO project(record_id,name,path,settings)
         VALUES (lower(hex(randomblob(4))) || char(45) || lower(hex(randomblob(2))) || char(45,55) || substr(lower(hex(randomblob(2))),2) || char(45,56) || substr(lower(hex(randomblob(2))),2) || char(45) || lower(hex(randomblob(6))),'presence-monitor-fixture',?,'{}')`,
      )
      .run(inside)
  }

  function presenceRow(sessionId: string) {
    db()
      .query(
        `INSERT INTO presence (session_id,harness,role,machine,project,cwd,first_seen,last_seen)
         VALUES (?,'claude','architect','m','presence-monitor-fixture',?,?,?)`,
      )
      .run(sessionId, inside, new Date(old).toISOString(), new Date(old).toISOString())
  }

  test('only the unrecorded, live, in-project session past the grace is reported', () => {
    registerProject()
    presenceRow('pm-recorded')
    const directory = directoryOf([
      entry('pm-recorded'),
      entry('pm-missing'),
      entry('pm-young', { startedAt: now - 1_000 }),
      entry('pm-outside', { cwd: '/nowhere/at/all' }),
      entry('pm-background', { kind: 'background' }),
    ])
    try {
      const observed = observeBoardPresence(db(), now, {
        sessionsDirectory: directory,
        facts: alive,
        platform: 'linux',
      })
      expect(observed.errors).toEqual([])
      expect(observed.conditions).toHaveLength(1)
      expect(observed.conditions[0]?.detail).toContain('1 live Claude session(s)')
      expect(observed.conditions[0]?.detail).toContain('pm-missing')
      expect(observed.conditions[0]?.detail).not.toContain('pm-recorded')
      expect(observed.conditions[0]?.detail).not.toContain('pm-outside')
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test('a dead pid and a missing registry directory give no condition and no error', () => {
    registerProject()
    const directory = directoryOf([entry('pm-dead')])
    try {
      expect(
        observeBoardPresence(db(), now, {
          sessionsDirectory: directory,
          facts: { ...alive, pidAlive: () => false },
        }),
      ).toEqual({ conditions: [], errors: [], unobservedKinds: new Set() })
      expect(
        observeBoardPresence(db(), now, {
          sessionsDirectory: join(directory, 'absent'),
          facts: alive,
        }),
      ).toEqual({ conditions: [], errors: [], unobservedKinds: new Set() })
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test.skipIf(process.getuid?.() === 0)(
    'an unreadable registry directory is an observation error, never an empty answer',
    () => {
      registerProject()
      const directory = directoryOf([entry('pm-denied')])
      try {
        chmodSync(directory, 0o000)
        const observed = observeBoardPresence(db(), now, {
          sessionsDirectory: directory,
          facts: alive,
        })
        expect(observed.conditions).toEqual([])
        expect(observed.errors).toHaveLength(1)
        expect(observed.errors[0]).toContain('board presence observation on')
      } finally {
        chmodSync(directory, 0o700)
        rmSync(directory, { recursive: true, force: true })
      }
    },
  )

  test('a presence table read failure is an error, never an empty answer', () => {
    registerProject()
    const directory = directoryOf([entry('pm-unreadable')])
    const broken = db()
    broken.exec('ALTER TABLE presence RENAME TO presence_hidden')
    try {
      const observed = observeBoardPresence(broken, now, {
        sessionsDirectory: directory,
        facts: alive,
      })
      expect(observed.conditions).toEqual([])
      expect(observed.errors).toHaveLength(1)
      expect(observed.errors[0]).toContain('board presence observation on')
    } finally {
      broken.exec('ALTER TABLE presence_hidden RENAME TO presence')
      rmSync(directory, { recursive: true, force: true })
    }
  })
})
