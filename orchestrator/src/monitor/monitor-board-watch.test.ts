import { describe, expect, test } from 'bun:test'
import { setMeta } from '../board/board-hosted-cache.ts'
import { BOARD_WATCH_LAST_PULL_KEY } from '../board/board-watch-record.ts'
import { writableDb } from '../database/db.ts'
import {
  BOARD_WATCH_LAG_WINDOW_MS,
  BOARD_WATCH_STALE_KEY_MS,
  boardWatchConditions,
  observeBoardWatch,
} from './monitor-board-watch.ts'

const now = Date.parse('2026-12-14T22:00:00.000Z')
const machine = 'mac-studio'

function value(input: { pullAgo: number; appliedAgo: number | null; lagMs: number | null }) {
  return JSON.stringify({
    pullAt: new Date(now - input.pullAgo).toISOString(),
    appliedAt: input.appliedAgo === null ? null : new Date(now - input.appliedAgo).toISOString(),
    lagMs: input.lagMs,
  })
}

describe('board watcher monitor condition', () => {
  test('replayed lag fixture is absent before the record and present after it', () => {
    const facts = { machine, platform: 'darwin' as const, value: null }
    expect(boardWatchConditions(facts, now)).toEqual([])

    const replayed = {
      ...facts,
      value: value({ pullAgo: 5_000, appliedAgo: 5_000, lagMs: 380_000 }),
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
          value: value({ pullAgo: 5_000, appliedAgo: 5_000, lagMs: 5_000 }),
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
          value: value({
            pullAgo: 5_000,
            appliedAgo: BOARD_WATCH_LAG_WINDOW_MS + 1,
            lagMs: 380_000,
          }),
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
          value: value({ pullAgo: 20 * 60_000, appliedAgo: null, lagMs: null }),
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

  test('an eight-day-old pull and an absent record are unobserved', () => {
    expect(
      boardWatchConditions(
        {
          machine,
          platform: 'linux',
          value: value({
            pullAgo: BOARD_WATCH_STALE_KEY_MS + 24 * 60 * 60_000,
            appliedAgo: null,
            lagMs: null,
          }),
        },
        now,
      ),
    ).toEqual([])
    expect(boardWatchConditions({ machine, platform: 'linux', value: null }, now)).toEqual([])
  })

  test('an unparseable record gives no condition', () => {
    expect(boardWatchConditions({ machine, platform: 'linux', value: '{not-json' }, now)).toEqual(
      [],
    )
  })

  test('observer reads the stored key and reports malformed content as an error', () => {
    const database = writableDb()
    setMeta(
      database,
      BOARD_WATCH_LAST_PULL_KEY,
      value({ pullAgo: 5_000, appliedAgo: 5_000, lagMs: 380_000 }),
    )
    expect(observeBoardWatch(database, now, 'linux').conditions).toEqual([
      expect.objectContaining({ kind: 'board-watch-lag' }),
    ])

    setMeta(database, BOARD_WATCH_LAST_PULL_KEY, '{not-json')
    const malformed = observeBoardWatch(database, now, 'linux')
    expect(malformed.conditions).toEqual([])
    expect(malformed.errors).toEqual([expect.stringContaining('board watcher observation on')])
  })
})
