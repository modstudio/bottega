import { describe, expect, test } from 'bun:test'
import {
  keepsPreviousVersion,
  TASK_DOCUMENT_VERSION_PAGE,
  versionCursorPosition,
  versionPage,
} from './task-document-revision.ts'

const plan = { role: 'plan', title: 'Plan', body: 'first' }

describe('which writes keep the replaced values', () => {
  test('a Requirements or Plan document keeps them when body, title or role changes', () => {
    for (const next of [{ body: 'second' }, { title: 'Renamed' }, { role: null }])
      expect(keepsPreviousVersion(plan, next)).toBe(true)
    expect(keepsPreviousVersion({ ...plan, role: 'requirements' }, { body: 'x' })).toBe(true)
  })

  test('an unchanged write and other documents keep nothing', () => {
    expect(keepsPreviousVersion(plan, { title: 'Plan', body: 'first', role: 'plan' })).toBe(false)
    for (const role of ['research', 'acceptance', null])
      expect(keepsPreviousVersion({ ...plan, role }, { body: 'second', role: 'plan' })).toBe(false)
  })
})

test('a page is capped and its cursor names the last row shown', () => {
  const rows = Array.from({ length: TASK_DOCUMENT_VERSION_PAGE + 1 }, (_, index) => ({
    id: `id-${index}`,
    version: `v${index}`,
    role: 'plan',
    title: 'Plan',
    body: '',
    author: null,
    at: '2026-12-01 10:00:00.123456+00',
  }))
  const page = versionPage(rows)
  expect(page.versions).toHaveLength(TASK_DOCUMENT_VERSION_PAGE)
  expect(versionCursorPosition(page.nextCursor!)).toEqual({
    at: '2026-12-01 10:00:00.123456+00',
    id: `id-${TASK_DOCUMENT_VERSION_PAGE - 1}`,
  })
  expect(versionPage(rows.slice(0, 2)).nextCursor).toBeNull()
  expect(() => versionCursorPosition('nonsense')).toThrow('invalid document version cursor')
})
