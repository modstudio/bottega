import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { addRun } from '../../test/fixtures/store.ts'
import {
  requireTreeServiceCliOwner,
  runTreeVars,
  treeServiceUnregisteredProjectError,
} from './tree-service-adapter.ts'

test("service recipe variables take the tree's name from its path, not its branch", () => {
  const runId = addRun({ agent: 'codex', job: 'implement', status: 'running' })
  const vars = runTreeVars(
    {
      record_id: runId,
      worktree: '/projects/example/.claude/worktrees/orch-run-name',
      cwd: '/projects/example',
      branch: 'DEV-2959-different-branch',
      launch_key: 'DEV-2959',
      launch_seed: null,
      session_id: 'session',
      recipe_snapshot: null,
      project_name: 'example',
      agent: 'codex',
    },
    {
      source: { path: `${PLATFORM_SLUG}.jsonc`, commit: 'abc123' },
      recipe: { create: [] },
      allocations: { index: 1, ports: {}, databases: {}, strings: {} },
    },
    '/projects/example',
  )

  expect(vars.name).toBe('orch-run-name')
  expect(vars.branch).toBe('DEV-2959-different-branch')
})

test("the CLI refuses another session's tree with its ownership remedy", () => {
  expect(() => requireTreeServiceCliOwner('owning-session', 'calling-session')).toThrow(
    'refusal: tree.service-session-owner-mismatch; cleared by: run the command from owning session owning-session',
  )
})

test('listing projects clears the unregistered service project refusal', () => {
  expect(treeServiceUnregisteredProjectError('missing').message).toContain(
    `refusal: tree.service-project-unregistered; cleared by: ${PLATFORM_SLUG} project list`,
  )
})
