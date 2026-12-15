import { expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { releaseRungAncestor } from './check-release-rungs-live.ts'

function git(repository: string, ...args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args],
    { cwd: repository, encoding: 'utf8' },
  ).trim()
}

test('release rung ancestry throws on missing objects and answers no for unrelated histories', () => {
  const repository = mkdtempSync(join(tmpdir(), 'release-rung-lineage-'))
  try {
    git(repository, 'init', '--initial-branch=main')
    writeFileSync(join(repository, 'base'), 'base')
    git(repository, 'add', 'base')
    git(repository, 'commit', '-m', 'base')
    const base = git(repository, 'rev-parse', 'HEAD')
    writeFileSync(join(repository, 'head'), 'head')
    git(repository, 'add', 'head')
    git(repository, 'commit', '-m', 'head')
    const head = git(repository, 'rev-parse', 'HEAD')
    rmSync(join(repository, '.git', 'objects', base.slice(0, 2), base.slice(2)))
    expect(() => releaseRungAncestor(repository, base, head)).toThrow(
      /failed for evidence[\s\S]*git fetch --all --prune/,
    )
  } finally {
    rmSync(repository, { recursive: true, force: true })
  }

  const unrelated = mkdtempSync(join(tmpdir(), 'release-rung-unrelated-'))
  try {
    git(unrelated, 'init', '--initial-branch=main')
    writeFileSync(join(unrelated, 'main'), 'main')
    git(unrelated, 'add', 'main')
    git(unrelated, 'commit', '-m', 'main')
    const main = git(unrelated, 'rev-parse', 'HEAD')
    git(unrelated, 'switch', '--orphan', 'other')
    writeFileSync(join(unrelated, 'other'), 'other')
    git(unrelated, 'add', 'other')
    git(unrelated, 'commit', '-m', 'other')
    expect(releaseRungAncestor(unrelated, main, git(unrelated, 'rev-parse', 'HEAD'))).toBe(false)
  } finally {
    rmSync(unrelated, { recursive: true, force: true })
  }
})
