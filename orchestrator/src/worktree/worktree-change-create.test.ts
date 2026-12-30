import { expect, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gitAt } from '../../../shared/git.ts'
import { buildTrackedWorktreeAddArgv } from '../recipe/tracked-worktree-add.ts'
import { addChangeWorktreeUnlocked, changeRecipeDatabaseName } from './worktree-create.ts'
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

test('change worktree creation reports fresh and existing branch ownership', () => {
  const path = mkdtempSync(join(tmpdir(), 'change-worktree-create-'))
  try {
    expect(gitAt(path, ['init']).code).toBe(0)
    writeFileSync(join(path, 'state.txt'), 'base\n')
    expect(gitAt(path, ['add', 'state.txt']).code).toBe(0)
    expect(
      gitAt(path, [
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.com',
        'commit',
        '-m',
        'base',
      ]).code,
    ).toBe(0)
    const base = gitAt(path, ['rev-parse', 'HEAD']).stdout.trim()
    const freshBranch = 'DEV-3027-fresh'
    const fresh = addChangeWorktreeUnlocked({
      repoRoot: path,
      base,
      existingBranch: false,
      identity: {
        path: join(path, 'trees', 'fresh'),
        branch: freshBranch,
        lockReason: 'change fresh e1',
        changeId: crypto.randomUUID(),
        taskKey: 'DEV-3027',
      },
    })
    expect(fresh.mintedBranch).toBe(freshBranch)

    const existingBranch = 'DEV-3027-existing'
    expect(gitAt(path, ['branch', existingBranch, base]).code).toBe(0)
    const existing = addChangeWorktreeUnlocked({
      repoRoot: path,
      base,
      existingBranch: true,
      identity: {
        path: join(path, 'trees', 'existing'),
        branch: existingBranch,
        lockReason: 'change existing e1',
        changeId: crypto.randomUUID(),
        taskKey: 'DEV-3027',
      },
    })
    expect(existing.mintedBranch).toBeNull()
  } finally {
    rmSync(path, { recursive: true, force: true })
  }
})

test('change worktree creation honors relative git metadata paths', () => {
  const path = mkdtempSync(join(tmpdir(), 'change-worktree-relative-paths-'))
  try {
    expect(gitAt(path, ['init']).code).toBe(0)
    writeFileSync(join(path, 'state.txt'), 'base\n')
    expect(gitAt(path, ['add', 'state.txt']).code).toBe(0)
    expect(
      gitAt(path, [
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.com',
        'commit',
        '-m',
        'base',
      ]).code,
    ).toBe(0)
    const base = gitAt(path, ['rev-parse', 'HEAD']).stdout.trim()
    const add = (name: string, relativePaths?: boolean) =>
      addChangeWorktreeUnlocked({
        repoRoot: path,
        base,
        existingBranch: false,
        relativePaths,
        identity: {
          path: join(path, 'trees', name),
          branch: `DEV-3032-${name}`,
          lockReason: `change ${name} e1`,
          changeId: crypto.randomUUID(),
          taskKey: 'DEV-3032',
        },
      })

    const relative = add('relative', true)
    const absolute = add('absolute')

    expect(readFileSync(join(relative.path, '.git'), 'utf8')).toMatch(/^gitdir: \.\.\//)
    expect(readFileSync(join(absolute.path, '.git'), 'utf8')).toMatch(/^gitdir: \//)
  } finally {
    rmSync(path, { recursive: true, force: true })
  }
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
  ).toEqual({ branch: 'DEV-2908-work', head: 'abc', locked: true, lockReason: 'demo change e2' })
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
    ).toEqual({ branch: 'DEV-2909-work', head: 'abc', locked: true, lockReason: 'demo change e2' })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
