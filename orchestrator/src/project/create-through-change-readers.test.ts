import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { relative, resolve } from 'node:path'

test('create_through_change production reads remain creation gates', () => {
  const root = resolve(import.meta.dir, '..')
  const readers = [...new Bun.Glob('**/*.ts').scanSync(root)]
    .filter((path) => !path.endsWith('.test.ts') && !path.split('/').includes('test'))
    .filter((path) => readFileSync(resolve(root, path), 'utf8').includes('.create_through_change'))
    .map((path) => relative(root, resolve(root, path)))
    .sort()

  // Every new read must be a creation gate; existing change actions must not depend on the switch.
  expect(readers).toEqual([
    'landing-tree/tree.ts',
    'lifecycle/reconciler-adapter.ts',
    'project/projects.ts',
    'run/run-change-tree-claim.ts',
    'workflow/workflow-handoff.ts',
  ])
})
