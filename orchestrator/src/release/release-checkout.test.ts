import { expect, test } from 'bun:test'
import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  git,
  gitRepository,
  removeGitRepository,
} from '../../test/fixtures/offline-branch-landing.ts'
import { fastForwardReleaseBranch } from './release-checkout.ts'

test('the fast-forward gate throws on a missing object and skips unrelated history', () => {
  const repository = gitRepository('release-checkout-lineage')
  try {
    const base = git(repository, 'rev-parse', 'HEAD')
    writeFileSync(join(repository, 'descendant.txt'), 'descendant\n')
    git(repository, 'add', 'descendant.txt')
    git(repository, 'commit', '-m', 'descendant')
    const descendant = git(repository, 'rev-parse', 'HEAD')
    git(repository, 'branch', 'origin/release', descendant)
    git(repository, 'reset', '--hard', base)
    rmSync(join(repository, '.git', 'objects', base.slice(0, 2), base.slice(2)))
    expect(() => fastForwardReleaseBranch(repository, 'release')).toThrow(/git fetch --all --prune/)
  } finally {
    removeGitRepository(repository)
  }

  const unrelated = gitRepository('release-checkout-unrelated')
  try {
    const main = git(unrelated, 'rev-parse', 'HEAD')
    git(unrelated, 'switch', '--orphan', 'other')
    writeFileSync(join(unrelated, 'other.txt'), 'other\n')
    git(unrelated, 'add', 'other.txt')
    git(unrelated, 'commit', '-m', 'other')
    git(unrelated, 'branch', 'origin/release')
    git(unrelated, 'switch', 'main')
    fastForwardReleaseBranch(unrelated, 'release')
    expect(git(unrelated, 'rev-parse', 'HEAD')).toBe(main)
  } finally {
    removeGitRepository(unrelated)
  }
})
