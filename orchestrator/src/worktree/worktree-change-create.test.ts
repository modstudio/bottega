import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildTrackedWorktreeAddArgv } from '../recipe/tracked-worktree-add.ts'
import { changeRecipeDatabaseName } from './worktree-create.ts'
import { observedChangeWorktree } from './worktree-inventory.ts'

test('change-owned creation adds the locked tree through the shared argv builder', () => {
  expect(
    buildTrackedWorktreeAddArgv({
      branch: 'DEV-2908-work',
      path: '/repo/.claude/worktrees/orch-change',
      base: 'origin/main',
      detached: false,
      existingBranch: false,
      lockReason: 'demo change e2',
    }),
  ).toEqual([
    'worktree',
    'add',
    '--lock',
    '--reason',
    'demo change e2',
    '-b',
    'DEV-2908-work',
    '/repo/.claude/worktrees/orch-change',
    'origin/main',
  ])
})

test('continuations reuse the change database identity', () => {
  const change = '01990000-0000-7000-8000-000000002908'
  expect(changeRecipeDatabaseName('/projects/demo', change)).toBe(`demo_wt_${change}`)
  expect(changeRecipeDatabaseName('/projects/demo', change)).not.toBe(
    changeRecipeDatabaseName('/projects/demo', crypto.randomUUID()),
  )
})

test('worktree observation reads the lock reason at the expected path', () => {
  expect(
    observedChangeWorktree(
      'worktree /repo/.claude/worktrees/orch-change\nHEAD abc\nbranch refs/heads/DEV-2908-work\nlocked demo change e2\n\n',
      '/repo/.claude/worktrees/orch-change',
    ),
  ).toEqual({ branch: 'DEV-2908-work', locked: true, lockReason: 'demo change e2' })
})

test('worktree observation finds a tree recorded through a symlinked path', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'observed-change-')))
  try {
    mkdirSync(join(root, 'real', 'orch-change'), { recursive: true })
    symlinkSync(join(root, 'real'), join(root, 'alias'))
    expect(
      observedChangeWorktree(
        `worktree ${join(root, 'real', 'orch-change')}\nHEAD abc\nbranch refs/heads/DEV-2909-work\nlocked demo change e2\n\n`,
        join(root, 'alias', 'orch-change'),
      ),
    ).toEqual({ branch: 'DEV-2909-work', locked: true, lockReason: 'demo change e2' })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
