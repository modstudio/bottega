import { expect, test } from 'bun:test'
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { addRun } from '../../test/fixtures/store.ts'
import { db } from '../database/db.ts'
import { git, gitOk, worktreeGitDir } from '../git/git-environment.ts'
import { removeSharedRefGuard } from '../resources/ref-guard.ts'
import {
  HARNESS_RUN_MARKER,
  installHarnessPushGuard,
  provisionWriterSharedGitRoots,
  workerGitConfigEnvironment,
} from './run-git-guard.ts'

test('writer roots include only an existing worktree .agents directory', () => {
  const root = mkdtempSync(join(tmpdir(), 'orch-writer-roots-'))
  const repoRoot = join(root, 'main')
  const path = join(root, 'worktree')
  const commonGitDir = join(repoRoot, '.git')
  const gitDir = join(commonGitDir, 'worktrees', 'orch-writer-roots')
  try {
    mkdirSync(path, { recursive: true })
    mkdirSync(gitDir, { recursive: true })
    mkdirSync(join(commonGitDir, 'objects'))
    mkdirSync(join(commonGitDir, 'refs', 'heads'), { recursive: true })
    mkdirSync(join(commonGitDir, 'logs', 'refs', 'heads'), { recursive: true })
    writeFileSync(join(path, '.git'), `gitdir: ${gitDir}\n`)
    writeFileSync(join(gitDir, 'commondir'), '../..\n')
    const worktree = {
      path,
      branch: 'DEV-1506-writer-roots',
      base: 'HEAD',
      repoRoot,
      source: 'git' as const,
    }
    const agentsPath = join(path, '.agents')

    expect(provisionWriterSharedGitRoots(worktree, true)).not.toContain(agentsPath)
    mkdirSync(agentsPath)
    expect(provisionWriterSharedGitRoots(worktree, true)).toContain(agentsPath)
    expect(provisionWriterSharedGitRoots(worktree, false)).toEqual([])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('harness marker makes the tracked pre-push hook refuse only its worktree', () => {
  const repoRoot = mkdtempSync(join(tmpdir(), 'orch-harness-guard-main-'))
  const path = join(repoRoot, '.claude', 'worktrees', 'orch-harness')
  const hook = join(import.meta.dir, '..', '..', '..', '.githooks', 'pre-push')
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
        'initial',
      ],
      repoRoot,
    )
    git(['worktree', 'add', '-b', 'DEV-1765-harness', path], repoRoot)
    const worktree = {
      path,
      branch: 'DEV-1765-harness',
      base: 'HEAD',
      repoRoot,
      source: 'git' as const,
    }
    const marker = join(worktreeGitDir(path), HARNESS_RUN_MARKER)

    installHarnessPushGuard(worktree, 'run-record-1765')

    expect(readFileSync(marker, 'utf8')).toBe('run-record-1765\n')
    expect(gitOk(['config', '--get', 'extensions.worktreeConfig'], repoRoot)).toBeNull()
    expect(gitOk(['config', '--get', 'core.hooksPath'], path)).toBeNull()
    const refused = Bun.spawnSync([hook, 'origin', repoRoot], {
      cwd: path,
      stdin: new Uint8Array(),
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(refused.exitCode).not.toBe(0)
    expect(refused.stderr.toString()).toContain(
      "harness run run-record-1765 refused: a harness run's tree never pushes",
    )

    unlinkSync(marker)
    const allowed = Bun.spawnSync([hook, 'origin', repoRoot], {
      cwd: path,
      stdin: new Uint8Array(),
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(allowed.exitCode).toBe(0)
  } finally {
    rmSync(repoRoot, { recursive: true, force: true })
  }
})

test('reader launch installs and selects a worker pre-push guard for the guarded origin', () => {
  const repoRoot = mkdtempSync(join(tmpdir(), 'orch-reader-guard-main-'))
  const path = join(repoRoot, '.claude', 'worktrees', 'orch-832')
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
        'initial',
      ],
      repoRoot,
    )
    git(['clone', '--shared', repoRoot, path], repoRoot)
    git(['remote', 'remove', 'origin'], path)
    writeFileSync(join(path, '.orch-run'), `832\n${repoRoot}\nsource: clone\n`)

    const environment = workerGitConfigEnvironment(
      { path, branch: '', base: 'HEAD', repoRoot, source: 'clone' },
      false,
      'review',
    )

    expect(environment?.GIT_CONFIG_KEY_0).toBe('core.hooksPath')
    const prePush = join(environment!.GIT_CONFIG_VALUE_0, 'pre-push')
    accessSync(prePush, constants.X_OK)
    expect(readFileSync(prePush, 'utf8')).toContain(
      'workers never push; the architect pushes after review',
    )
    const workerEnv = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: repoRoot,
      ...environment,
    }
    const hook = Bun.spawnSync([prePush, 'origin', path], {
      cwd: repoRoot,
      env: workerEnv,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(hook.exitCode).not.toBe(0)
    expect(hook.stderr.toString()).toContain(
      'workers never push; the architect pushes after review',
    )
    expect(hook.stderr.toString()).toContain('push originates from the guarded repository')
    const push = Bun.spawnSync(['git', 'push', repoRoot, 'HEAD:refs/heads/x'], {
      cwd: path,
      env: workerEnv,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(push.exitCode).not.toBe(0)
    expect(push.stderr.toString()).toContain(
      'workers never push; the architect pushes after review',
    )
    expect(gitOk(['show-ref', '--verify', 'refs/heads/x'], repoRoot)).toBeNull()
  } finally {
    rmSync(repoRoot, { recursive: true, force: true })
  }
})

test('a read-only ref guard is pending before publication, claimed afterwards, and settled on removal', () => {
  const runId = addRun({ agent: 'codex', job: 'understand', status: 'running' })
  const repoRoot = mkdtempSync(join(tmpdir(), 'orch-recorded-guard-main-'))
  const path = join(repoRoot, '.claude', 'worktrees', 'recorded-reader')
  const database = db()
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
        'initial',
      ],
      repoRoot,
    )
    git(['clone', '--shared', repoRoot, path], repoRoot)
    git(['remote', 'remove', 'origin'], path)
    writeFileSync(join(path, '.orch-run'), `${runId}\n${repoRoot}\nsource: clone\n`)
    database.exec('CREATE TEMP TABLE ref_guard_transitions (state TEXT NOT NULL)')
    database.exec(
      `CREATE TEMP TRIGGER ref_guard_insert AFTER INSERT ON resource_claim
       WHEN NEW.kind='ref_guard' BEGIN
         INSERT INTO ref_guard_transitions VALUES (NEW.state);
       END`,
    )
    database.exec(
      `CREATE TEMP TRIGGER ref_guard_update AFTER UPDATE OF state ON resource_claim
       WHEN NEW.kind='ref_guard' BEGIN
         INSERT INTO ref_guard_transitions VALUES (NEW.state);
       END`,
    )

    workerGitConfigEnvironment(
      { path, branch: '', base: 'HEAD', repoRoot, source: 'clone' },
      false,
      'understand',
    )
    expect(database.query('SELECT state FROM ref_guard_transitions').all()).toEqual([
      { state: 'pending' },
      { state: 'claimed' },
    ])
    removeSharedRefGuard(repoRoot, runId)
    expect(
      database
        .query("SELECT state FROM resource_claim WHERE root_run_record_id=? AND kind='ref_guard'")
        .get(runId),
    ).toEqual({ state: 'released' })
  } finally {
    database.exec('DROP TRIGGER IF EXISTS ref_guard_insert')
    database.exec('DROP TRIGGER IF EXISTS ref_guard_update')
    database.exec('DROP TABLE IF EXISTS ref_guard_transitions')
    rmSync(repoRoot, { recursive: true, force: true })
  }
})

test('a cursor-tree turn installs and removes the guard under the turn owner', () => {
  const landingRunId = addRun({ agent: 'harness', job: 'land', status: 'ok' })
  const turnRunId = addRun({
    agent: 'codex',
    job: 'implement',
    status: 'running',
    parent: landingRunId,
    turn: 1,
  })
  const repoRoot = mkdtempSync(join(tmpdir(), 'orch-cursor-guard-main-'))
  const path = join(repoRoot, '.claude', 'worktrees', 'cursor-tree')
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
        'initial',
      ],
      repoRoot,
    )
    git(['worktree', 'add', '-b', 'DEV-2577-cursor', path], repoRoot)
    writeFileSync(join(path, '.orch-run'), `${landingRunId}\n${repoRoot}\nsource: worktree\n`)

    const environment = workerGitConfigEnvironment(
      {
        path,
        branch: 'DEV-2577-cursor',
        base: 'HEAD',
        repoRoot,
        source: 'cursor',
      },
      true,
      'implement',
      turnRunId,
    )!
    const guardPath = environment.GIT_CONFIG_VALUE_0
    expect(guardPath).toEndWith(`/orch-guards/${turnRunId}`)
    expect(existsSync(guardPath)).toBeTrue()

    removeSharedRefGuard(repoRoot, turnRunId)
    expect(existsSync(guardPath)).toBeFalse()
  } finally {
    rmSync(repoRoot, { recursive: true, force: true })
  }
})

test('writer launch refuses pushes and attributed commits without enforcing task keys', () => {
  const repoRoot = mkdtempSync(join(tmpdir(), 'orch-writer-guard-main-'))
  const path = join(repoRoot, '.claude', 'worktrees', 'orch-939')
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
        'initial',
      ],
      repoRoot,
    )
    git(['worktree', 'add', '-b', 'DEV-939-writer', path], repoRoot)
    writeFileSync(join(path, '.orch-run'), `939\n${repoRoot}\nsource: worktree\n`)

    const environment = workerGitConfigEnvironment(
      { path, branch: 'DEV-939-writer', base: 'HEAD', repoRoot, source: 'git' },
      true,
      'implement',
    )!
    const workerEnv = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: repoRoot,
      ...environment,
    }
    const push = Bun.spawnSync(['git', 'push', repoRoot, 'HEAD:refs/heads/pushed'], {
      cwd: path,
      env: workerEnv,
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(push.exitCode).not.toBe(0)
    expect(push.stderr.toString()).toContain(
      'workers never push; the architect pushes after review',
    )
    expect(gitOk(['show-ref', '--verify', 'refs/heads/pushed'], repoRoot)).toBeNull()

    const clean = Bun.spawnSync(
      [
        'git',
        '-c',
        'user.name=Orch Test',
        '-c',
        'user.email=orch@example.invalid',
        'commit',
        '--allow-empty',
        '-m',
        'message without a project task key',
      ],
      { cwd: path, env: workerEnv, stdout: 'pipe', stderr: 'pipe' },
    )
    expect(clean.exitCode).toBe(0)

    const attributed = Bun.spawnSync(
      [
        'git',
        '-c',
        'user.name=Orch Test',
        '-c',
        'user.email=orch@example.invalid',
        'commit',
        '--allow-empty',
        '-m',
        'Co-authored-by: Claude <bot@anthropic.com>',
      ],
      { cwd: path, env: workerEnv, stdout: 'pipe', stderr: 'pipe' },
    )
    expect(attributed.exitCode).not.toBe(0)
    expect(attributed.stderr.toString()).toContain('AI attribution is not allowed')
  } finally {
    rmSync(repoRoot, { recursive: true, force: true })
  }
})
