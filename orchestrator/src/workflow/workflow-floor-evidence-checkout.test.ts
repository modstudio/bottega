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
