import { expect, test } from 'bun:test'
import { runTreeHolderDecision } from './may-release.ts'
import { holdersForNamers } from './run-tree-namers.ts'

const cursor = {
  kind: 'cursor' as const,
  number: 7,
  workflow: 'ship-task',
  project: 'segnavia',
  reference: ' --cursor 7 --project segnavia',
}

test('a cursor, a live run and a terminal owner map to their typed holder facts', () => {
  expect(holdersForNamers([cursor, { kind: 'live-run', recordId: 'run-b' }], 'run-a')).toEqual([
    {
      kind: 'cursor-names-tree',
      cursorId: '7',
      workflow: 'ship-task',
      reference: ' --cursor 7 --project segnavia',
    },
    { kind: 'live-run', runId: 'run-b' },
    { kind: 'terminal-run-owner', runId: 'run-a' },
  ])
})

test('no namers and no owner map to no holders', () => {
  expect(holdersForNamers([], null)).toEqual([])
})

test('a terminal owner alone keeps nothing and a naming cursor keeps with its own remedy', () => {
  expect(runTreeHolderDecision(holdersForNamers([], 'run-a'))).toBeUndefined()
  const decision = runTreeHolderDecision(holdersForNamers([cursor], 'run-a'))
  expect(decision).toMatchObject({ kind: 'keep', cause: 'cursor-names-tree' })
  expect(decision?.kind === 'keep' && decision.remedy).toContain('workflow next --cursor 7')
})
