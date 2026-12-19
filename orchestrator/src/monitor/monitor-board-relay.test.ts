import { beforeEach, describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { PresenceFacts } from '../board/board-presence-sync.ts'
import { db } from '../database/db.ts'
import { fixtureProjectRecordId } from '../database/test-database.fixture.ts'
import { boardRelayConditions, observeBoardRelay } from './monitor-board-relay.ts'

const now = Date.parse('2026-12-16T12:00:00.000Z')
const machine = 'mac-studio'
const session = (sessionId: string, startedAt: number) => ({ sessionId, startedAt })
const facts = (relayOn: boolean, sessions: ReturnType<typeof session>[]) => ({
  machine,
  platform: 'linux' as const,
  relayOn,
  sessions,
})

describe('board relay condition', () => {
  test('relay off with live sessions gives one condition naming three ids from the oldest start', () => {
    expect(
      boardRelayConditions(
        facts(false, [session('s3', 30), session('s1', 10), session('s4', 40), session('s2', 20)]),
        now,
      ),
    ).toEqual([
      {
        kind: 'board-relay-off',
        subject: 'machine:mac-studio',
        since: new Date(10).toISOString(),
        ageMs: now - 10,
        detail: 'Board relay is off on mac-studio with 4 live Claude session(s): s1, s2, s3.',
        action: `run ${PLATFORM_SLUG} config set board.relay on --machine`,
      },
    ])
  })

  test('relay on, or no live sessions, gives none', () => {
    expect(boardRelayConditions(facts(true, [session('a', 1)]), now)).toEqual([])
    expect(boardRelayConditions(facts(false, []), now)).toEqual([])
  })
})

describe('observeBoardRelay', () => {
  beforeEach(() => fixtureProjectRecordId(db()))

  const inside = resolve(import.meta.dir, '../../..')
  const alive: PresenceFacts = { pidAlive: () => true, socketExists: () => true }
  const entry = (sessionId: string, cwd = inside) => ({
    sessionId,
    messagingSocketPath: `/tmp/${sessionId}.sock`,
    pid: 4242,
    procStart: '1',
    kind: 'interactive',
    cwd,
    startedAt: now - 60_000,
  })

  function directoryOf(entries: Record<string, unknown>[]): string {
    const root = mkdtempSync(join(tmpdir(), 'monitor-board-relay-'))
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
         VALUES (lower(hex(randomblob(4))) || char(45) || lower(hex(randomblob(2))) || char(45,55) || substr(lower(hex(randomblob(2))),2) || char(45,56) || substr(lower(hex(randomblob(2))),2) || char(45) || lower(hex(randomblob(6))),'relay-monitor-fixture',?,'{}')`,
      )
      .run(inside)
  }

  test('relay off names the machine and counts only the in-project session', () => {
    registerProject()
    const directory = directoryOf([entry('rm-inside'), entry('rm-outside', '/nowhere/at/all')])
    try {
      const observed = observeBoardRelay(db(), now, {
        sessionsDirectory: directory,
        facts: alive,
        relayOn: false,
      })
      expect(observed.errors).toEqual([])
      expect(observed.conditions).toHaveLength(1)
      expect(observed.conditions[0]?.kind).toBe('board-relay-off')
      expect(observed.conditions[0]?.subject).toMatch(/^machine:.+/)
      expect(observed.conditions[0]?.detail).toContain('1 live Claude session(s)')
      expect(observed.conditions[0]?.detail).toContain('rm-inside')
      expect(observed.conditions[0]?.detail).not.toContain('rm-outside')
      expect(
        observeBoardRelay(db(), now, { sessionsDirectory: directory, facts: alive, relayOn: true })
          .conditions,
      ).toEqual([])
    } finally {
      rmSync(directory, { recursive: true, force: true })
    }
  })

  test.skipIf(process.getuid?.() === 0)(
    'a registry read failure is an error, never a clean machine',
    () => {
      registerProject()
      const directory = directoryOf([entry('rm-denied')])
      try {
        chmodSync(directory, 0o000)
        const observed = observeBoardRelay(db(), now, {
          sessionsDirectory: directory,
          facts: alive,
          relayOn: false,
        })
        expect(observed.conditions).toEqual([])
        expect(observed.errors).toHaveLength(1)
        expect(observed.errors[0]).toContain('board relay observation on')
      } finally {
        chmodSync(directory, 0o700)
        rmSync(directory, { recursive: true, force: true })
      }
    },
  )
})
