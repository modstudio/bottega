import { expect, test } from 'bun:test'
import { runTree, runTreeSql } from './run-tree.ts'

test('chooses a run tree consistently for SQL queries and loaded rows', () => {
  expect(runTreeSql('r')).toBe('COALESCE(r.worktree,r.cwd)')
  expect(runTree({ worktree: '/worktree', cwd: '/cwd' })).toBe('/worktree')
  expect(runTree({ worktree: null, cwd: '/cwd' })).toBe('/cwd')
  expect(runTree({ worktree: null, cwd: null })).toBeNull()
})
