import { expect, test } from 'bun:test'
import { runTreeChoiceViolations } from './check-run-tree-choice.ts'

test('refuses a hand-written run tree choice outside the owning module', () => {
  const source = [
    'const canonical = `SELECT coalesce( x.worktree, x.cwd ) FROM run x`',
    'const reversed = `SELECT COALESCE(x.cwd, x.worktree) FROM run x`',
    'const aliases = `SELECT IFNULL(x.worktree, y.cwd) FROM run x`',
    'const unaliased = `SELECT COALESCE(worktree, cwd) FROM run`',
    'const row = value.worktree ?? fallback.cwd',
    'const reversedRow = value.cwd ?? fallback.worktree',
  ].join('\n')

  expect(runTreeChoiceViolations(source, 'orchestrator/src/example.ts')).toEqual([
    'orchestrator/src/example.ts:1: use runTreeSql from orchestrator/src/run/run-tree.ts',
    'orchestrator/src/example.ts:2: use runTreeSql from orchestrator/src/run/run-tree.ts',
    'orchestrator/src/example.ts:3: use runTreeSql from orchestrator/src/run/run-tree.ts',
    'orchestrator/src/example.ts:4: use runTreeSql from orchestrator/src/run/run-tree.ts',
    'orchestrator/src/example.ts:5: use runTree from orchestrator/src/run/run-tree.ts',
    'orchestrator/src/example.ts:6: use runTree from orchestrator/src/run/run-tree.ts',
  ])
})

test('accepts source without a hand-written run tree choice', () => {
  expect(
    runTreeChoiceViolations(
      "const sql = `SELECT ${runTreeSql('x')} FROM run x`",
      'orchestrator/src/example.ts',
    ),
  ).toEqual([])
})

test('leaves CASE and ternary spellings outside the measured class', () => {
  const source = [
    'const sql = `CASE WHEN r.worktree IS NULL THEN r.cwd ELSE r.worktree END`',
    'const tree = row.worktree ? row.worktree : row.cwd',
  ].join('\n')

  expect(runTreeChoiceViolations(source, 'orchestrator/src/example.ts')).toEqual([])
})

test('allows the run tree module to own the SQL fragment', () => {
  expect(
    runTreeChoiceViolations(
      'const sql = `COALESCE(r.worktree,r.cwd)`',
      'orchestrator/src/run/run-tree.ts',
    ),
  ).toEqual([])
})
