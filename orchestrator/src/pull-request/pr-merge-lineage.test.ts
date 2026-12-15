import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cliPullRequestMergeAdapterWithPostLanding } from './pr-merge.ts'

function git(repository: string, ...args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args],
    { cwd: repository, encoding: 'utf8' },
  ).trim()
}

function adapter() {
  return cliPullRequestMergeAdapterWithPostLanding({} as never)
}

test('landing state refuses when a missing object makes its merge base unknowable', () => {
  const repository = mkdtempSync(join(tmpdir(), 'pr-merge-lineage-'))
  try {
    git(repository, 'init', '--initial-branch=main')
    writeFileSync(join(repository, 'base'), 'base')
    git(repository, 'add', 'base')
    git(repository, 'commit', '-m', 'base')
    const base = git(repository, 'rev-parse', 'HEAD')
    git(repository, 'switch', '-c', 'change')
    writeFileSync(join(repository, 'head'), 'head')
    git(repository, 'add', 'head')
    git(repository, 'commit', '-m', 'head')
    const head = git(repository, 'rev-parse', 'HEAD')
    git(repository, 'switch', 'main')
    writeFileSync(join(repository, 'remote'), 'remote')
    git(repository, 'add', 'remote')
    git(repository, 'commit', '-m', 'remote')
    const origin = join(repository, 'origin.git')
    git(repository, 'init', '--bare', origin)
    git(repository, 'remote', 'add', 'origin', origin)
    git(repository, 'push', '-u', 'origin', 'main')
    git(repository, 'switch', 'change')
    rmSync(join(repository, '.git', 'objects', base.slice(0, 2), base.slice(2)))

    expect(() => adapter().landingState(repository, head, 'main')).toThrow(
      /landing merge-base lookup failed[\s\S]*git fetch --all --prune[\s\S]*pull-request\.command-failed/,
    )
  } finally {
    rmSync(repository, { recursive: true, force: true })
  }
})

test('landing state refuses unrelated histories as no common ancestor', () => {
  const repository = mkdtempSync(join(tmpdir(), 'pr-merge-unrelated-'))
  try {
    git(repository, 'init', '--initial-branch=main')
    writeFileSync(join(repository, 'main'), 'main')
    git(repository, 'add', 'main')
    git(repository, 'commit', '-m', 'main')
    const origin = join(repository, 'origin.git')
    git(repository, 'init', '--bare', origin)
    git(repository, 'remote', 'add', 'origin', origin)
    git(repository, 'push', '-u', 'origin', 'main')
    git(repository, 'switch', '--orphan', 'change')
    writeFileSync(join(repository, 'change'), 'change')
    git(repository, 'add', 'change')
    git(repository, 'commit', '-m', 'change')
    const head = git(repository, 'rev-parse', 'HEAD')

    expect(() => adapter().landingState(repository, head, 'main')).toThrow('no common ancestor')
  } finally {
    rmSync(repository, { recursive: true, force: true })
  }
})
