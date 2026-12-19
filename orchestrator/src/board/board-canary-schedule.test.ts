import { expect, test } from 'bun:test'
import { boardCanaryDue } from './board-canary-schedule.ts'

const base = { enabled: true, intervalMinutes: 30, lastCanaryAt: 0, now: 30 * 60_000 }

test('a canary is due when scheduling is on and the interval has elapsed', () => {
  expect(boardCanaryDue(base)).toBe(true)
  expect(boardCanaryDue({ ...base, now: 31 * 60_000 })).toBe(true)
  expect(boardCanaryDue({ ...base, lastCanaryAt: null })).toBe(true)
})

test('a canary is never due when scheduling is off or the interval has not elapsed', () => {
  expect(boardCanaryDue({ ...base, enabled: false })).toBe(false)
  expect(boardCanaryDue({ ...base, enabled: false, lastCanaryAt: null })).toBe(false)
  expect(boardCanaryDue({ ...base, now: 30 * 60_000 - 1 })).toBe(false)
})

test('the interval setting sets the threshold', () => {
  expect(boardCanaryDue({ ...base, intervalMinutes: 5, now: 5 * 60_000 })).toBe(true)
  expect(boardCanaryDue({ ...base, intervalMinutes: 60 })).toBe(false)
})
