import { describe, expect, test } from 'bun:test'
import {
  BOARD_WATCH_LAST_PULL_KEY,
  recordBoardWatchPull,
} from '../board/board-watch-record.ts'
import { writableDb } from '../database/db.ts'
import {
  BOARD_WATCH_LAG_WINDOW_MS,
  boardWatchConditions,
  observeBoardWatch,
} from './monitor-board-watch.ts'

const now = Date.parse('2026-12-14T22:00:00.000Z')
const machine = 'mac-studio'

function record(input: { pullAgo: number; appliedAgo: number | null; lagMs: number | null }) {
  return {
    pullAt: new Date(now - input.pullAgo).toISOString(),
    appliedAt: input.appliedAgo === null ? null : new Date(now - input.appliedAgo).toISOString(),
    lagMs: input.lagMs,
  }
}

describe('board watcher monitor condition', () => {
  test('replayed lag fixture is absent before the record and present after it', () => {
    const facts = { machine, platform: 'darwin' as const, record: null, error: null }
    expect(boardWatchConditions(facts, now)).toEqual([])

    const replayed = {
      ...facts,
      record: record({ pullAgo: 5_000, appliedAgo: 5_000, lagMs: 380_000 }),
    }
    expect(boardWatchConditions(replayed, now)).toEqual([
      expect.objectContaining({
        kind: 'board-watch-lag',
        subject: 'machine:mac-studio',
        action: expect.stringContaining('~/Library/Logs/orch-board-watch/launchd.log'),
      }),
    ])
  })

  test('replayed healthy fixture has no lag finding', () => {
    expect(
      boardWatchConditions(
        {
          machine,
          platform: 'linux',
          record: record({ pullAgo: 5_000, appliedAgo: 5_000, lagMs: 5_000 }),
          error: null,
        },
        now,
      ),
    ).toEqual([])
  })

  test('lag outside the applied window has no finding', () => {
    expect(
      boardWatchConditions(
        {
          machine,
          platform: 'linux',
          record: record({
            pullAgo: 5_000,
            appliedAgo: BOARD_WATCH_LAG_WINDOW_MS + 1,
            lagMs: 380_000,
          }),
          error: null,
        },
        now,
      ),
    ).toEqual([])
  })

  test('a pull twenty minutes old reports a silent watcher', () => {
    expect(
      boardWatchConditions(
        {
          machine,
          platform: 'linux',
          record: record({ pullAgo: 20 * 60_000, appliedAgo: null, lagMs: null }),
          error: null,
        },
        now,
      ),
    ).toEqual([
      expect.objectContaining({
        kind: 'board-watch-silent',
        subject: 'machine:mac-studio',
        action: 'run systemctl --user restart orch-board-watch.service',
      }),
    ])
  })

  test('an eight-day-old pull is silent while an absent record is unobserved', () => {
    expect(
      boardWatchConditions(
        {
          machine,
          platform: 'linux',
          record: record({ pullAgo: 8 * 24 * 60 * 60_000, appliedAgo: null, lagMs: null }),
          error: null,
        },
        now,
      ),
    ).toEqual([expect.objectContaining({ kind: 'board-watch-silent' })])
    expect(
      boardWatchConditions({ machine, platform: 'linux', record: null, error: null }, now),
    ).toEqual([])
  })

  test('observer reads the stored key and reports malformed content as an error', () => {
    const database = writableDb()
    recordBoardWatchPull(now - 5_000, 1, 380_000, database)
    expect(observeBoardWatch(database, now, 'linux').conditions).toEqual([
      expect.objectContaining({ kind: 'board-watch-lag' }),
    ])

    database
      .query('UPDATE schema_meta SET value=? WHERE key=?')
      .run('{not-json', BOARD_WATCH_LAST_PULL_KEY)
    const malformed = observeBoardWatch(database, now, 'linux')
    expect(malformed.conditions).toEqual([])
    expect(malformed.errors).toEqual([expect.stringContaining('board watcher observation on')])
  })
})
