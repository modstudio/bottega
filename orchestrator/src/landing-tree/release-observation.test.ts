import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { newRecordId } from '../../../shared/record-id.ts'
import { addRun, dir } from '../../test/fixtures/store.ts'
import { upsertProject } from '../project/projects.ts'
import { LANDING_TREE_JOB } from '../run/synthetic-lifecycle-job.ts'
import { observeLandingTreeRelease } from './release-observation.ts'

test('an absent terminal landing tree is releasable unless its branch is landing', () => {
  const id = addRun({ agent: '(architect)', job: LANDING_TREE_JOB, status: 'ok' })
  const project = `absent-landing-observation-${id}`
  const branch = `DEV-1023-orch-${id}`
  upsertProject({
    recordId: newRecordId(),
    name: project,
    path: join(dir, project),
    settings: { trunk: 'main' },
  })
  const row = {
    job: LANDING_TREE_JOB,
    repo: project,
    worktree: join(dir, project, '.claude', 'worktrees', `orch-${id}-land`),
    branch,
    sessionId: 'owner',
    launchKey: 'DEV-1023',
    status: 'ok',
    treeExists: false,
    landingInFlight: false,
    explicitTreeRemovalRequested: false,
  }

  expect(observeLandingTreeRelease(row)).toEqual({ action: 'release' })
  expect(observeLandingTreeRelease({ ...row, landingInFlight: true })).toEqual({
    action: 'keep',
    reason: 'landing tree held by session owner: landing is in flight',
    hold: 'landing-progress',
  })
})

function git(repository: string, ...args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args],
    { cwd: repository, encoding: 'utf8' },
  ).trim()
}

function observationRow(project: string, repository: string, branch: string) {
  return {
    job: LANDING_TREE_JOB,
    repo: project,
    worktree: repository,
    branch,
    sessionId: 'owner',
    launchKey: null,
    status: 'ok',
    treeExists: true,
    landingInFlight: false,
    explicitTreeRemovalRequested: false,
  }
}

test('landing observation holds when a missing object makes the merge base unknowable', () => {
  const repository = mkdtempSync(join(tmpdir(), 'landing-observation-missing-'))
  try {
    git(repository, 'init', '--initial-branch=main')
    writeFileSync(join(repository, 'base'), 'base')
    git(repository, 'add', 'base')
    git(repository, 'commit', '-m', 'base')
    const base = git(repository, 'rev-parse', 'HEAD')
    git(repository, 'switch', '-c', 'change')
    writeFileSync(join(repository, 'change'), 'change')
    git(repository, 'add', 'change')
    git(repository, 'commit', '-m', 'change')
    git(repository, 'switch', 'main')
    writeFileSync(join(repository, 'main'), 'main')
    git(repository, 'add', 'main')
    git(repository, 'commit', '-m', 'main')
    const project = `landing-observation-missing-${Date.now()}`
    upsertProject({
      recordId: newRecordId(),
      name: project,
      path: repository,
      settings: { trunk: 'main' },
    })
    rmSync(join(repository, '.git', 'objects', base.slice(0, 2), base.slice(2)))

    const decision = observeLandingTreeRelease(observationRow(project, repository, 'change'))
    expect(decision.action).toBe('keep')
    if (decision.action === 'release')
      throw new Error('expected the missing lineage to hold the tree')
    expect(decision.reason).toMatch(/merge base cannot-tell:[\s\S]*git fetch --all --prune/)
  } finally {
    rmSync(repository, { recursive: true, force: true })
  }
})

test('landing observation keeps unrelated histories unavailable', () => {
  const repository = mkdtempSync(join(tmpdir(), 'landing-observation-unrelated-'))
  try {
    git(repository, 'init', '--initial-branch=main')
    writeFileSync(join(repository, 'main'), 'main')
    git(repository, 'add', 'main')
    git(repository, 'commit', '-m', 'main')
    git(repository, 'switch', '--orphan', 'change')
    writeFileSync(join(repository, 'change'), 'change')
    git(repository, 'add', 'change')
    git(repository, 'commit', '-m', 'change')
    const project = `landing-observation-unrelated-${Date.now()}`
    upsertProject({
      recordId: newRecordId(),
      name: project,
      path: repository,
      settings: { trunk: 'main' },
    })

    const decision = observeLandingTreeRelease(observationRow(project, repository, 'change'))
    expect(decision.action).toBe('keep')
    if (decision.action === 'release')
      throw new Error('expected unrelated histories to hold the tree')
    expect(decision.reason).toContain('no common ancestor')
  } finally {
    rmSync(repository, { recursive: true, force: true })
  }
})
