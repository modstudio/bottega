import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import { printShownTask } from './task-print.ts'
import type { TaskRow } from './task-row.ts'
import type { TaskComment } from './task-types.ts'

const task = { key: 'DEV-1', project: 'workshop', status_category: 'open', title: 'T' } as TaskRow
const comments = Array.from({ length: 7 }, (_, index) => ({
  id: `comment-${index + 1}`,
  body: `said ${index + 1}`,
  created_at: `2026-10-0${index + 1}T00:00:00.000Z`,
  actor_name: 'A',
})) as TaskComment[]
const shown = { task, comments, documents: [] }
let lines: string[]

beforeEach(() => {
  lines = []
  spyOn(console, 'log').mockImplementation((message) => lines.push(String(message)))
})
afterEach(() => mock.restore())

const output = () => lines.join('\n')

test('prints decisions before working state marked temporary, newest first', () => {
  printShownTask(shown, {
    allComments: false,
    state: [
      { kind: 'fact', body: 'older fact', updatedAt: '2026-10-01T00:00:00.000Z' },
      { kind: 'ruling', body: 'ruled', updatedAt: '2026-10-01T00:00:00.000Z' },
      { kind: 'position', body: 'newer position', updatedAt: '2026-10-02T00:00:00.000Z' },
    ],
  })

  expect(output()).toMatch(
    /Decisions:[\s\S]*You[\s\S]*ruled[\s\S]*Working state:\nTemporary[\s\S]*Agent[\s\S]*newer position[\s\S]*Fact[\s\S]*older fact[\s\S]*comment-7/,
  )
})

test('folds older comments with their count and prints every one on request', () => {
  printShownTask(shown, { allComments: false, state: [] })

  expect(output()).toContain('2 older comments hidden')
  expect(output()).toContain('task show DEV-1 --all-comments')
  expect(output()).not.toContain('said 2')
  expect(output()).toContain('said 3')
  expect(output()).not.toContain('Decisions')
  expect(output()).not.toContain('Working state')

  lines = []
  printShownTask(shown, { allComments: true, state: [] })
  expect(output()).toContain('said 1')
  expect(output()).not.toContain('hidden')
})

test('a failed state read is stated and the rest of the task still prints', () => {
  printShownTask(shown, { allComments: false, state: null })

  expect(output()).toContain('could not be read')
  expect(output()).toContain('said 7')
})
