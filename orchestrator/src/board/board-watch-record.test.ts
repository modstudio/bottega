import { expect, test } from 'bun:test'
import { writableDb } from '../database/db.ts'
import {
  BOARD_WATCH_LAST_PULL_KEY,
  readBoardWatchRecord,
  recordBoardWatchPull,
} from './board-watch-record.ts'

test('stored pull records preserve or replace applied lag from completed pulls', () => {
  const database = writableDb()
  const firstAt = Date.parse('2026-12-14T21:00:00.000Z')
  const zeroAt = Date.parse('2026-12-14T21:01:00.000Z')
  const appliedAt = Date.parse('2026-12-14T21:02:00.000Z')
  const acknowledgementAt = Date.parse('2026-12-14T21:03:00.000Z')

  recordBoardWatchPull(firstAt, 1, 380_000, database)
  recordBoardWatchPull(zeroAt, 0, null, database)
  expect(readBoardWatchRecord(database)).toEqual({
    record: {
      pullAt: new Date(zeroAt).toISOString(),
      appliedAt: new Date(firstAt).toISOString(),
      lagMs: 380_000,
    },
    error: null,
  })

  recordBoardWatchPull(appliedAt, 2, 5_000, database)
  expect(readBoardWatchRecord(database)).toEqual({
    record: {
      pullAt: new Date(appliedAt).toISOString(),
      appliedAt: new Date(appliedAt).toISOString(),
      lagMs: 5_000,
    },
    error: null,
  })

  recordBoardWatchPull(acknowledgementAt, 1, null, database)
  expect(readBoardWatchRecord(database)).toEqual({
    record: {
      pullAt: new Date(acknowledgementAt).toISOString(),
      appliedAt: new Date(appliedAt).toISOString(),
      lagMs: 5_000,
    },
    error: null,
  })
})

test('a stored pull record with a numeric applied time reports an error', () => {
  const database = writableDb()
  database
    .query('INSERT INTO schema_meta(key,value) VALUES (?,?)')
    .run(
      BOARD_WATCH_LAST_PULL_KEY,
      JSON.stringify({
        pullAt: '2026-12-14T21:00:00.000Z',
        appliedAt: 1_700_000_000_000,
        lagMs: 380_000,
      }),
    )

  expect(readBoardWatchRecord(database)).toEqual({
    record: null,
    error: 'invalid board watch pull record',
  })
})
