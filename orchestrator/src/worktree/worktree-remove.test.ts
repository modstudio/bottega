import { afterEach, describe, expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_NAME, PLATFORM_SLUG } from '../../../shared/brand.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import {
  missingCommitFixture,
  missingCommitOutsideHeadFixture,
  unrelatedCommitFixture,
} from '../../test/fixtures/missing-commit.ts'
import {
  git as fixtureGit,
  gitRepository,
  removeGitRepository,
} from '../../test/fixtures/offline-branch-landing.ts'
import { addRun } from '../../test/fixtures/store.ts'
import { db, nowIso } from '../database/db.ts'
import { git } from '../git/git-environment.ts'
import { teardownHostedChangeTreeChildren } from '../lifecycle/change-tree-teardown.ts'
import { upsertProject } from '../project/projects.ts'
import { claimRecipePortBlock } from '../resources/resource-claims.ts'
import { createReadOnlyWorktree } from './worktree-readonly.ts'
import {
  branchTip,
  changesInIndex,
  checkedOutBranchPath,
  readOnlyRemovalRefusal,
  removeBranch,
  removeFor,
  removeReadOnlyDirectory,
  removeWorktree,
  teardownChangeTreeChildren,
} from './worktree-remove.ts'

const directories: string[] = []
const originalPath = process.env.PATH

test(`legacy removal leaves a ${PLATFORM_NAME}-locked change tree and names reclaim`, () => {
  const repository = gitRepository('locked-change-removal')
  const worktreePath = `${repository}-tree`
  const changeId = '01990000-0000-7000-8000-000000002928'
  const undone = `${repository}-undone`
  try {
    upsertProject({
      recordId: newRecordId(),
      name: `locked-change-removal-${newRecordId()}`,
      path: repository,
      settings: { worktree: { recipe: { stop: `touch '${undone}'` } } },
    })
    fixtureGit(repository, 'worktree', 'add', '--detach', worktreePath, 'HEAD')
    fixtureGit(
      repository,
      'worktree',
      'lock',
      '--reason',
      `${PLATFORM_SLUG} ${changeId} e2`,
      worktreePath,
    )
    const worktree = {
      path: worktreePath,
      repoRoot: repository,
      branch: '',
      base: 'HEAD',
      source: 'recipe' as const,
    }
    const refusal = {
      removed: false,
      detail: `${worktreePath} belongs to change ${changeId}; run ${PLATFORM_SLUG} tree reclaim ${changeId}`,
    }
    expect(removeWorktree(worktree, true, null)).toEqual(refusal)
    const runId = addRun({ agent: 'codex', job: 'implement', status: 'failed' })
    expect(removeFor(worktree, repository, false, true, runId)).toEqual(refusal)
    expect(existsSync(undone)).toBeFalse()
    expect(existsSync(worktreePath)).toBeTrue()
  } finally {
    fixtureGit(repository, 'worktree', 'unlock', worktreePath)
    removeGitRepository(worktreePath)
    removeGitRepository(repository)
  }
})

test('observed changes do not fall back when a resolvable trunk has an unknowable fork point', () => {
  const fixture = missingCommitFixture('worktree-remove-lineage-')
  const run = (args: string[]): string => git(args, fixture.repo)
  try {
    run(['checkout', '--detach', fixture.head])
    run(['update-ref', 'refs/heads/main', fixture.other])
    expect(() =>
      changesInIndex(
        { path: fixture.repo, branch: 'main', base: fixture.missing, repoRoot: fixture.repo },
        false,
        undefined,
        run,
        (args) => {
          try {
            return run(args)
          } catch {
            return null
          }
        },
        run,
      ),
    ).toThrow(/git merge-base HEAD main[\s\S]*git fetch --all --prune/)
  } finally {
    fixture.cleanup()
  }
})

test('an unregistered repository with unrelated main history keeps its recorded-base fallback', () => {
  const fixture = unrelatedCommitFixture('worktree-remove-unrelated-')
  const run = (args: string[]): string => git(args, fixture.repo)
  try {
    run(['checkout', '--detach', fixture.head])
    run(['update-ref', 'refs/heads/main', fixture.other])
    const result = changesInIndex(
      { path: fixture.repo, branch: 'work', base: fixture.head, repoRoot: fixture.repo },
      false,
      undefined,
      run,
      (args) => {
        try {
          return run(args)
        } catch {
          return null
        }
      },
      run,
    )
    expect(result.since).toBe(fixture.head)
  } finally {
    fixture.cleanup()
  }
})

test('an unreadable recorded base outside HEAD ancestry is not a false below-base verdict', () => {
  const fixture = missingCommitOutsideHeadFixture('worktree-remove-base-lineage-')
  const run = (args: string[]): string => git(args, fixture.repo)
  try {
    expect(() =>
      changesInIndex(
        { path: fixture.repo, branch: 'work', base: fixture.missing, repoRoot: fixture.repo },
        false,
        undefined,
        run,
        (args) => {
          try {
            return run(args)
          } catch {
            return null
          }
        },
        run,
      ),
    ).toThrow(/git merge-base --is-ancestor[\s\S]*git fetch --all --prune/)
  } finally {
    fixture.cleanup()
  }
})

function fakeGit(localRefs = ''): { log: string } {
  const root = mkdtempSync(join(tmpdir(), 'orch-fake-git-'))
  const bin = join(root, 'bin')
  const log = join(root, 'calls')
  mkdirSync(bin)
  writeFileSync(
    join(bin, 'git'),
    `#!/bin/sh
printf '%s\\n' "$*" >> '${log}'
case "$1" in
  for-each-ref) printf '${localRefs}' ;;
  rev-parse) printf 'tip\\n' ;;
  symbolic-ref) printf 'DEV-668-test\\n' ;;
  status) ;;
  show-ref) exit 1 ;;
  worktree) if [ "$2" = remove ]; then /bin/rm -rf "$4"; fi ;;
esac
`,
  )
  chmodSync(join(bin, 'git'), 0o755)
  directories.push(root)
  process.env.PATH = `${bin}:${originalPath ?? ''}`
  return { log }
}

afterEach(() => {
  process.env.PATH = originalPath
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

test('an explicit observed-change lower bound bypasses base and merge-base selection', () => {
  const calls: string[] = []
  const result = changesInIndex(
    {
      path: '/tree',
      branch: 'DEV-1257-work',
      base: 'recorded-base',
      repoRoot: '/repo',
      source: 'git',
      mintedBranch: 'DEV-1257-work',
    },
    false,
    'architect-read',
    (args) => {
      calls.push(args.join(' '))
      return ''
    },
    (args) => {
      calls.push(args.join(' '))
      return ''
    },
    (args) => {
      calls.push(args.join(' '))
      return args[0] === 'diff' ? 'read-bounded patch' : ''
    },
  )

  expect(result.since).toBe('architect-read')
  expect(result.diff).toBe('read-bounded patch')
  expect(calls).toContain('diff --cached architect-read')
})

test('observed changes without an explicit bound still use the trunk merge-base', () => {
  const calls: string[] = []
  const result = changesInIndex(
    {
      path: '/tree',
      branch: 'DEV-1257-work',
      base: 'recorded-base',
      repoRoot: '/repo',
      source: 'git',
      mintedBranch: 'DEV-1257-work',
    },
    false,
    undefined,
    (args) => {
      calls.push(args.join(' '))
      return ''
    },
    (args) => {
      calls.push(args.join(' '))
      return ''
    },
    (args) => {
      calls.push(args.join(' '))
      return args[0] === 'diff' ? 'whole patch' : ''
    },
    () => {
      return { commit: 'trunk-merge-base', usedRecordedFallback: false }
    },
    () => true,
  )

  expect(result.since).toBe('trunk-merge-base')
  expect(result.diff).toBe('whole patch')
  expect(calls).toContain('diff --cached trunk-merge-base')
})

test('a branch cut ahead of the local trunk never diffs below its recorded base', () => {
  const calls: string[] = []
  const result = changesInIndex(
    {
      path: '/tree',
      branch: 'DEV-1257-work',
      base: 'run-base',
      repoRoot: '/repo',
      source: 'git',
      mintedBranch: 'DEV-1257-work',
    },
    false,
    undefined,
    (args) => {
      calls.push(args.join(' '))
      return ''
    },
    (args) => {
      calls.push(args.join(' '))
      const since = args.find((arg) => arg === 'run-base' || arg === 'caller-trunk-tip')
      if (args.includes('--name-only'))
        return since === 'run-base' ? 'work.txt\0' : 'landed.txt\0work.txt\0'
      if (args.includes('--numstat'))
        return since === 'run-base' ? '1\t0\twork.txt' : '1\t0\tlanded.txt\n1\t0\twork.txt'
      return ''
    },
    (args) => {
      calls.push(args.join(' '))
      return args[0] === 'diff' ? 'run patch' : ''
    },
    () => ({ commit: 'caller-trunk-tip', usedRecordedFallback: false }),
    () => false,
  )

  expect(result.since).toBe('run-base')
  expect(result.files).toEqual(['work.txt'])
  expect(result.insertions).toBe(1)
  expect(calls).toContain('diff --cached run-base')
})

describe('worktree removal safety', () => {
  test('finds an exact branch that remains checked out in a registered worktree', () => {
    const porcelain = `worktree /projects/example
HEAD aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
branch refs/heads/main

worktree /projects/example/.claude/worktrees/dev-1470
HEAD bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
branch refs/heads/DEV-1470-guard
`

    expect(checkedOutBranchPath(porcelain, 'DEV-1470-guard')).toBe(
      '/projects/example/.claude/worktrees/dev-1470',
    )
    expect(checkedOutBranchPath(porcelain, 'dev-1470-guard')).toBeNull()
  })

  test('a branch tip read tolerates a missing repository', () => {
    const missing = join(tmpdir(), `orch-missing-repository-${crypto.randomUUID()}`)

    expect(branchTip(missing, 'DEV-1470-missing')).toBeNull()
  })

  test('reader deletion accepts only this project clone or its partial reader directory', () => {
    const repoRoot = '/projects/alpha'
    expect(
      readOnlyRemovalRefusal({
        path: repoRoot,
        repoRoot,
        gitEntryExists: true,
        borrowedSource: repoRoot,
      }),
    ).toContain('main checkout or an ancestor')
    expect(
      readOnlyRemovalRefusal({
        path: '/projects',
        repoRoot,
        gitEntryExists: true,
        borrowedSource: repoRoot,
      }),
    ).toContain('main checkout or an ancestor')
    expect(
      readOnlyRemovalRefusal({
        path: '/projects/alpha/.claude/worktrees/orch-1',
        repoRoot,
        gitEntryExists: true,
        borrowedSource: '/projects/bravo',
      }),
    ).toContain('does not identify a reader clone borrowing')
    expect(
      readOnlyRemovalRefusal({
        path: '/tmp/orch-1',
        repoRoot,
        gitEntryExists: false,
        borrowedSource: null,
      }),
    ).toContain('has no .git and is outside')
    expect(
      readOnlyRemovalRefusal({
        path: '/projects/alpha/.claude/worktrees/orch-1',
        repoRoot,
        gitEntryExists: false,
        borrowedSource: null,
      }),
    ).toBeNull()
    expect(
      readOnlyRemovalRefusal({
        path: '/projects/alpha/.claude/worktrees/orch-1',
        repoRoot,
        gitEntryExists: true,
        borrowedSource: repoRoot,
      }),
    ).toBeNull()
  })

  test('a reader release that leaves provisioned residue reports failure', () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'orch-remove-reader-residue-'))
    const runId = addRun({ agent: 'claude', job: 'review-lens', status: 'running' })
    let vendor = ''
    try {
      git(['init', '--initial-branch=main'], repoRoot)
      git(
        [
          '-c',
          'user.name=Orch Test',
          '-c',
          'user.email=orch@example.invalid',
          'commit',
          '--allow-empty',
          '-m',
          'base',
        ],
        repoRoot,
      )
      const base = git(['rev-parse', 'HEAD'], repoRoot)
      const worktree = createReadOnlyWorktree(repoRoot, runId, base)
      vendor = join(worktree.path, 'vendor')
      const pkg = join(vendor, 'pkg')
      mkdirSync(pkg, { recursive: true })
      writeFileSync(join(pkg, 'file'), 'provisioned\n')
      chmodSync(vendor, 0o500)

      const outcome = removeReadOnlyDirectory(worktree)

      expect(outcome.removed).toBeFalse()
      expect(outcome.detail).toContain(worktree.path)
      expect(existsSync(worktree.path)).toBeTrue()
    } finally {
      if (vendor && existsSync(vendor)) chmodSync(vendor, 0o700)
      rmSync(repoRoot, { recursive: true, force: true })
    }
  })

  test('forced fallback leaves a branch removeFor decided to keep', () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'orch-remove-main-'))
    const path = join(repoRoot, 'tree')
    mkdirSync(path)
    writeFileSync(join(path, '.orch-run'), '1\n')
    directories.push(repoRoot)
    const git = fakeGit()
    upsertProject({
      recordId: newRecordId(),
      name: 'remove-safety',
      path: repoRoot,
      settings: { worktree: { remove: 'exit 1' } },
    })

    const outcome = removeFor(
      {
        path,
        branch: 'DEV-668-test',
        base: 'base',
        repoRoot,
        source: 'recipe',
        mintedBranch: 'DEV-668-test',
      },
      repoRoot,
      true,
      true,
    )

    expect(outcome.removed).toBeTrue()
    expect(readFileSync(git.log, 'utf8')).not.toContain('branch -D DEV-668-test')
  })

  test('missing inline-recipe teardown fills the recorded path and never runs in main', () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'orch-remove-root-'))
    const path = join(repoRoot, 'missing-tree')
    directories.push(repoRoot)
    const git = fakeGit()
    upsertProject({
      recordId: newRecordId(),
      name: 'teardown-safety',
      path: repoRoot,
      settings: {
        worktree: {
          recipe: {
            stop:
              `test "{path}" = '${path}' && test "{name}" = 'missing-tree' && ` +
              `case "$(pwd -P)" in '${realpathSync(tmpdir())}'/orch-teardown-*) ;; *) exit 1 ;; esac`,
          },
        },
      },
    })

    const outcome = removeFor(
      {
        path,
        branch: 'DEV-668-test',
        base: 'base',
        repoRoot,
        source: 'recipe',
        mintedBranch: 'DEV-668-test',
      },
      repoRoot,
      false,
      true,
      'run-record-id-668',
    )

    expect(outcome).toEqual({ removed: true, detail: `${path} was already gone` })
    expect(readFileSync(git.log, 'utf8')).not.toContain('branch -D DEV-668-test')
  })

  test('an adopted change-tree orphan with no run row still tears down its recipe', () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'orch-remove-orphan-'))
    const path = join(repoRoot, 'orphan-tree')
    const marker = join(repoRoot, 'torn-down')
    mkdirSync(path)
    directories.push(repoRoot)
    git(['init', '--initial-branch=main'], repoRoot)
    git(
      [
        '-c',
        'user.name=Orch Test',
        '-c',
        'user.email=orch@example.invalid',
        'commit',
        '--allow-empty',
        '-m',
        'base',
      ],
      repoRoot,
    )
    upsertProject({
      recordId: newRecordId(),
      name: `orphan-teardown-${Date.now()}`,
      path: repoRoot,
      settings: {
        worktree: {
          recipe: { stop: `touch '${marker}'` },
        },
      },
    })

    expect(
      teardownChangeTreeChildren({
        worktree: {
          path,
          branch: 'DEV-2909-orphan',
          base: 'base',
          repoRoot,
          source: 'recipe',
          mintedBranch: 'DEV-2909-orphan',
        },
        changeId: 'change-without-a-run',
      }),
    ).toEqual({ ok: true })
    expect(existsSync(marker)).toBeTrue()
  })

  test('hosted children teardown without a run row executes and observes each undo in order', async () => {
    const root = addRun({ agent: 'codex', job: 'implement', status: 'running' })
    const treeId = '01a28041-4421-7695-a32d-19939cef0d68'
    claimRecipePortBlock(db(), {
      rootRunId: root,
      runId: root,
      projectId: null,
      claimedAt: nowIso(),
      band: { start: 24_800, end: 24_820 },
      label: treeId.replaceAll('-', ''),
      probe: () => true,
    })
    const events: string[] = []
    const children = [
      {
        id: 'compose',
        kind: 'compose' as const,
        name: `t_${treeId.replaceAll('-', '')}`,
        observed: 'present' as const,
        undo: { project: `t_${treeId.replaceAll('-', '')}`, files: ['compose.yml'] },
      },
      {
        id: 'database',
        kind: 'database' as const,
        name: `t_${treeId.replaceAll('-', '')}_app`,
        observed: 'present' as const,
        undo: { engine: 'postgres', name: `t_${treeId.replaceAll('-', '')}_app` },
      },
      {
        id: 'ports',
        kind: 'ports' as const,
        name: 'ports',
        observed: 'present' as const,
        undo: { start: 24_800, size: 10 },
      },
    ]

    expect(
      await teardownHostedChangeTreeChildren({
        children,
        projectRoot: '/project',
        treeId,
        composeUndo: (child) => {
          events.push(`undo:${child.kind}`)
          return { ok: true }
        },
        databaseUndo: (child) => {
          events.push(`undo:${child.kind}`)
          return { ok: true }
        },
        observe: async (child) => {
          events.push(`observe:${child.kind}`)
        },
      }),
    ).toEqual({ ok: true })
    expect(events).toEqual([
      'undo:compose',
      'observe:compose',
      'undo:database',
      'observe:database',
      'observe:ports',
    ])
    expect(
      db().query("SELECT state FROM resource_claim WHERE allocation_key='ports:24800'").get(),
    ).toEqual({ state: 'released' })
  })

  test('a case peer prevents the project remover from running when the exact branch is absent', () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'orch-remove-case-peer-'))
    const path = join(repoRoot, 'tree')
    const removerRan = join(repoRoot, 'remover-ran')
    mkdirSync(path)
    directories.push(repoRoot)
    fakeGit('worktree-DEV-1470-case\\tpeer-tip\\n')
    upsertProject({
      recordId: newRecordId(),
      name: `remove-case-peer-${Date.now()}`,
      path: repoRoot,
      settings: { worktree: { remove: `touch '${removerRan}'` } },
    })

    const outcome = removeFor(
      {
        path,
        branch: 'worktree-dev-1470-case',
        base: 'base',
        repoRoot,
        source: 'recipe',
        mintedBranch: 'worktree-dev-1470-case',
      },
      repoRoot,
    )

    expect(outcome.removed).toBeFalse()
    expect(outcome.detail).toContain('worktree-dev-1470-case')
    expect(outcome.detail).toContain('worktree-DEV-1470-case')
    expect(existsSync(removerRan)).toBeFalse()
  })

  test('branch deletion refuses when the exact tip moved after classification', () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'orch-remove-moved-tip-'))
    directories.push(repoRoot)
    const git = fakeGit('DEV-1470-moved\\tnew-tip\\n')

    expect(() => removeBranch(repoRoot, 'DEV-1470-moved', 'classified-tip')).toThrow(
      'branch moved since it was classified',
    )
    expect(readFileSync(git.log, 'utf8')).not.toContain('update-ref -d')
  })
})
