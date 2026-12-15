import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { newRecordId } from '../../../shared/record-id.ts'
import { db } from '../database/db.ts'
import { upsertProject } from '../project/projects.ts'
import { productionResolveCheckout } from './workflow-floor-evidence-checkout.ts'

function git(repository: string, ...args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args],
    { cwd: repository, encoding: 'utf8' },
  ).trim()
}

function register(repository: string, suffix: string): string {
  const project = `floor-checkout-${suffix}-${Date.now()}`
  upsertProject({
    recordId: newRecordId(),
    name: project,
    path: repository,
    settings: { trunk: 'main' },
  })
  return project
}

function corruptFirstTrunkRef(repository: string): { head: string; missing: string } {
  const head = git(repository, 'rev-parse', 'HEAD')
  git(repository, 'branch', 'change', head)
  git(repository, 'switch', '-c', 'remote-main')
  writeFileSync(join(repository, 'middle'), 'middle')
  git(repository, 'add', 'middle')
  git(repository, 'commit', '-m', 'middle')
  const missing = git(repository, 'rev-parse', 'HEAD')
  writeFileSync(join(repository, 'tip'), 'tip')
  git(repository, 'add', 'tip')
  git(repository, 'commit', '-m', 'tip')
  git(repository, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
  git(repository, 'switch', 'main')
  rmSync(join(repository, '.git', 'objects', missing.slice(0, 2), missing.slice(2)))
  return { head, missing }
}

function recordLanding(
  project: string,
  branch: string,
  tip: string,
  mergeCommit: string,
): void {
  db()
    .query(
      `INSERT INTO branch_landing_record
        (record_id,project,project_record_id,branch,tip,pr_number,merge_commit,merged_at,recorded_at)
       VALUES (?,?,(SELECT record_id FROM project WHERE name=?),?,?,1,?,'2026-12-15','2026-12-15')`,
    )
    .run(newRecordId(), project, project, branch, tip, mergeCommit)
}

test('floor checkout keeps scanning after a trunk ref cannot tell and a later ref says yes', () => {
  const repository = mkdtempSync(join(tmpdir(), 'floor-checkout-later-yes-'))
  try {
    git(repository, 'init', '--initial-branch=main')
    writeFileSync(join(repository, 'base'), 'base')
    git(repository, 'add', 'base')
    git(repository, 'commit', '-m', 'base')
    const { head } = corruptFirstTrunkRef(repository)
    const project = register(repository, 'later-yes')

    const answer = productionResolveCheckout(
      repository,
      head,
      'change',
      { project, worktree: repository },
      db(),
    )
    expect(answer.headIsOnTrunk).toBe(true)
  } finally {
    rmSync(repository, { recursive: true, force: true })
  }
})

test('floor checkout throws after a trunk ref cannot tell and no later ref says yes', () => {
  const repository = mkdtempSync(join(tmpdir(), 'floor-checkout-no-yes-'))
  try {
    git(repository, 'init', '--initial-branch=main')
    writeFileSync(join(repository, 'base'), 'base')
    git(repository, 'add', 'base')
    git(repository, 'commit', '-m', 'base')
    const { head } = corruptFirstTrunkRef(repository)
    git(repository, 'switch', '--orphan', 'unrelated')
    writeFileSync(join(repository, 'unrelated'), 'unrelated')
    git(repository, 'add', 'unrelated')
    git(repository, 'commit', '-m', 'unrelated')
    git(repository, 'branch', '-D', 'main')
    git(repository, 'branch', '-m', 'main')
    const project = register(repository, 'no-yes')

    expect(() =>
      productionResolveCheckout(
        repository,
        head,
        'change',
        { project, worktree: repository },
        db(),
      ),
    ).toThrow(/failed for evidence[\s\S]*git fetch --all --prune/)
  } finally {
    rmSync(repository, { recursive: true, force: true })
  }
})

test('floor checkout throws when recorded landing ancestry cannot be read', () => {
  const repository = mkdtempSync(join(tmpdir(), 'floor-checkout-landing-missing-'))
  try {
    git(repository, 'init', '--initial-branch=main')
    writeFileSync(join(repository, 'head'), 'head')
    git(repository, 'add', 'head')
    git(repository, 'commit', '-m', 'head')
    const head = git(repository, 'rev-parse', 'HEAD')
    git(repository, 'switch', '--orphan', 'landing-chain')
    writeFileSync(join(repository, 'middle'), 'middle')
    git(repository, 'add', 'middle')
    git(repository, 'commit', '-m', 'middle')
    const missing = git(repository, 'rev-parse', 'HEAD')
    writeFileSync(join(repository, 'landing'), 'landing')
    git(repository, 'add', 'landing')
    git(repository, 'commit', '-m', 'landing')
    const landing = git(repository, 'rev-parse', 'HEAD')
    git(repository, 'switch', 'main')
    const project = register(repository, 'landing-missing')
    recordLanding(project, 'change', head, landing)
    rmSync(join(repository, '.git', 'objects', missing.slice(0, 2), missing.slice(2)))

    let failure: unknown
    try {
      productionResolveCheckout(
        repository,
        head,
        'change',
        { project, worktree: repository },
        db(),
      )
    } catch (error) {
      failure = error
    }
    expect(failure).toBeInstanceOf(Error)
    expect((failure as Error).message).toContain(`target ${head}`)
    expect((failure as Error).message).toMatch(/failed for evidence[\s\S]*git fetch --all --prune/)
  } finally {
    rmSync(repository, { recursive: true, force: true })
  }
})

test('floor checkout throws instead of reading missing ancestry as false', () => {
  const repository = mkdtempSync(join(tmpdir(), 'floor-checkout-missing-'))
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
    const head = git(repository, 'rev-parse', 'HEAD')
    git(repository, 'switch', 'main')
    writeFileSync(join(repository, 'main'), 'main')
    git(repository, 'add', 'main')
    git(repository, 'commit', '-m', 'main')
    const project = register(repository, 'missing')
    rmSync(join(repository, '.git', 'objects', base.slice(0, 2), base.slice(2)))

    expect(() =>
      productionResolveCheckout(
        repository,
        head,
        'change',
        { project, worktree: repository },
        db(),
      ),
    ).toThrow(/failed for evidence[\s\S]*git fetch --all --prune/)
  } finally {
    rmSync(repository, { recursive: true, force: true })
  }
})

test('floor checkout keeps unrelated ancestry as a known no', () => {
  const repository = mkdtempSync(join(tmpdir(), 'floor-checkout-unrelated-'))
  try {
    git(repository, 'init', '--initial-branch=main')
    writeFileSync(join(repository, 'main'), 'main')
    git(repository, 'add', 'main')
    git(repository, 'commit', '-m', 'main')
    git(repository, 'switch', '--orphan', 'change')
    writeFileSync(join(repository, 'change'), 'change')
    git(repository, 'add', 'change')
    git(repository, 'commit', '-m', 'change')
    const head = git(repository, 'rev-parse', 'HEAD')
    const project = register(repository, 'unrelated')

    const answer = productionResolveCheckout(
      repository,
      head,
      'change',
      { project, worktree: repository },
      db(),
    )
    expect(answer.headIsTipOrAncestor).toBe(true)
    expect(answer.headIsOnTrunk).toBe(false)
    expect(answer.branchTipIsOnTrunk).toBe(false)
  } finally {
    rmSync(repository, { recursive: true, force: true })
  }
})
