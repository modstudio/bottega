import { expect, test } from 'bun:test'
import { slowLegsCompleted } from './collect-slow-stamp.ts'

test('the stamp is recorded when both slow legs ran and succeeded', () => {
  expect(
    slowLegsCompleted([
      { source: 'git', ok: true },
      { source: 'tasks', ok: true },
    ]),
  ).toBe(true)
})

test('a leg that did not run leaves the stamp unrecorded', () => {
  expect(slowLegsCompleted([{ source: 'git', ok: true }])).toBe(false)
  expect(slowLegsCompleted([{ source: 'tasks', ok: true }])).toBe(false)
  expect(slowLegsCompleted([])).toBe(false)
})

test('a leg that failed leaves the stamp unrecorded', () => {
  expect(
    slowLegsCompleted([
      { source: 'git', ok: true },
      { source: 'tasks', ok: false },
    ]),
  ).toBe(false)
})
