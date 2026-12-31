import { expect, test } from 'bun:test'
import {
  advanceCompleteReads,
  describeShapeRange,
  inShapeRange,
  planShapeRange,
  requestedShapeRange,
} from './task-shape-range.ts'

const NOW = new Date('2026-06-30T12:00:00.000Z')
const DEFAULT_SINCE = '2026-05-31T12:00:00.000Z'
const LONG_AGO = '2026-05-01T00:00:00.000Z'

const plan = (
  flags: { since?: string; until?: string } = {},
  reads: Parameters<typeof planShapeRange>[0]['reads'] = {},
  readsClosed = false,
) =>
  planShapeRange({
    requested: requestedShapeRange(flags),
    projects: ['app', 'web'],
    reads,
    readsClosed,
    now: NOW,
  })

const task = (updated: string | null, closed: string | null = null, project = 'app') => ({
  project,
  updated_at: updated,
  closed_at: closed,
})

test('the default counts the last 30 days', () => {
  expect(plan().range).toEqual({ since: DEFAULT_SINCE, until: null })
  expect(inShapeRange(plan(), task(DEFAULT_SINCE))).toBe(true)
  expect(inShapeRange(plan(), task('2026-05-30T00:00:00.000Z'))).toBe(false)
})

test('all has no lower bound and until includes its whole day', () => {
  const found = plan({ since: 'all', until: '2026-06-01' })
  expect(found.range).toEqual({ since: null, until: '2026-06-01' })
  expect(inShapeRange(found, task('2000-01-01T00:00:00.000Z'))).toBe(true)
  expect(inShapeRange(found, task('2026-06-01T23:59:59.999Z'))).toBe(true)
  expect(inShapeRange(found, task('2026-06-02T00:00:00.000Z'))).toBe(false)
})

test('a task is dated by the later of its two stamps, and one with neither is kept', () => {
  const old = '2020-01-01T00:00:00.000Z'
  const recent = '2026-06-10T00:00:00.000Z'
  expect(inShapeRange(plan(), task(old, recent))).toBe(true)
  expect(inShapeRange(plan(), task(recent, old))).toBe(true)
  expect(inShapeRange(plan(), task(old, old))).toBe(false)
  expect(inShapeRange(plan(), task(null, null))).toBe(true)
})

test('a value that is not a date, or since after until, is refused naming the flag', () => {
  for (const since of ['yesterday', '2026-02-30', '2026-6-1', ''])
    expect(() => requestedShapeRange({ since })).toThrow('--since')
  for (const until of ['all', '2026-13-01'])
    expect(() => requestedShapeRange({ until })).toThrow('--until')
  expect(() => requestedShapeRange({ since: '2026-06-02', until: '2026-06-01' })).toThrow(
    /--since[\s\S]*--until/,
  )
  expect(() => requestedShapeRange({ since: '2026-06-01', until: '2026-06-01' })).not.toThrow()
  expect(() => plan({ until: '2020-01-01' })).toThrow(/--until[\s\S]*--since/)
})

test('each project catches up to its own last complete read', () => {
  const found = plan({}, { app: { open: LONG_AGO }, web: { open: '2026-06-29T00:00:00.000Z' } })
  expect(found.range.since).toBe(LONG_AGO)
  expect(found.projects).toEqual({ app: LONG_AGO })
  expect(inShapeRange(found, task('2026-05-02T00:00:00.000Z'))).toBe(true)
  expect(inShapeRange(found, task('2026-05-02T00:00:00.000Z', null, 'web'))).toBe(false)
  expect(describeShapeRange(found)).toContain(`app since ${LONG_AGO}`)
  expect(describeShapeRange(found)).toContain(DEFAULT_SINCE)
  expect(describeShapeRange(found)).not.toContain('\n')
})

test('a given since is used as is', () => {
  const found = plan({ since: '2026-06-20' }, { app: { open: LONG_AGO } })
  expect(found.range.since).toBe('2026-06-20T00:00:00.000Z')
  expect(found.projects).toEqual({})
})

test('a plain run reads and advances the open mark, a closed run the closed mark and both', () => {
  const reads = { app: { open: '2026-04-01T00:00:00.000Z', closed: LONG_AGO } }
  const startedAt = NOW.toISOString()
  expect(plan({}, reads).range.since).toBe('2026-04-01T00:00:00.000Z')
  expect(advanceCompleteReads(reads, plan({}, reads), startedAt, new Set())?.app).toEqual({
    open: startedAt,
    closed: LONG_AGO,
  })
  const closed = { app: { open: LONG_AGO, closed: LONG_AGO } }
  expect(plan({}, reads, true).range.since).toBe(LONG_AGO)
  expect(advanceCompleteReads(closed, plan({}, closed, true), startedAt, new Set())?.app).toEqual({
    open: startedAt,
    closed: startedAt,
  })
})

test('a run records only a mark it reached back to, and never with --until', () => {
  const reads = { app: { open: LONG_AGO }, web: {} }
  const startedAt = NOW.toISOString()
  const narrow = advanceCompleteReads(
    reads,
    plan({ since: '2026-06-29' }, reads),
    startedAt,
    new Set(),
  )
  expect(narrow).toEqual(reads)
  const all = advanceCompleteReads(reads, plan({ since: 'all' }, reads), startedAt, new Set())
  expect(all).toEqual({ app: { open: startedAt }, web: { open: startedAt } })
  // A closed run that reaches 30 days does not reach an open mark older than that.
  expect(advanceCompleteReads(reads, plan({}, reads, true), startedAt, new Set())?.app).toEqual({
    open: LONG_AGO,
    closed: startedAt,
  })
  expect(
    advanceCompleteReads(reads, plan({ until: '2026-06-30' }, reads), startedAt, new Set()),
  ).toBeNull()
})
