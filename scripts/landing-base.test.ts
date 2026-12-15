import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveLandingBase } from './landing-base.ts'

function git(repository: string, ...args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args],
    { cwd: repository, encoding: 'utf8' },
  ).trim()
}

test('landing base keeps its check prefix when lineage cannot be established', () => {
  const repository = mkdtempSync(join(tmpdir(), 'landing-base-lineage-'))
  try {
    git(repository, 'init', '--initial-branch=main')
    writeFileSync(join(repository, 'base'), 'base')
    git(repository, 'add', 'base')
    git(repository, 'commit', '-m', 'base')
    const base = git(repository, 'rev-parse', 'HEAD')
    git(repository, 'branch', 'origin/main')
    writeFileSync(join(repository, 'head'), 'head')
    git(repository, 'add', 'head')
    git(repository, 'commit', '-m', 'head')
    rmSync(join(repository, '.git', 'objects', base.slice(0, 2), base.slice(2)))

    expect(() => resolveLandingBase(repository, 'fixture-check')).toThrow(
      /fixture-check could not resolve CI merge base.*git fetch --all --prune/,
    )
  } finally {
    rmSync(repository, { recursive: true, force: true })
  }
})
