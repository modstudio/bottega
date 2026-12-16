import { afterEach, expect, mock, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { git } from '../git/git-environment.ts'
import { unmatchedChangeTreeRelease } from './close-out.fixture.ts'
import { closeOutRun } from './close-out.ts'
import {
  archivedClonePath,
  cleanFixture,
  closeOutFixture,
} from './reader-scratch-close-out.fixture.ts'

afterEach(() => mock.restore())

test('reader close-out archives deinitialised submodule Git storage', async () => {
  const fixture = closeOutFixture({ submodule: true })
  try {
    git(['submodule', 'deinit', '-f', 'nested'], fixture.worktree)
    const result = await closeOutRun(fixture.id, {
      releaseChangeTree: unmatchedChangeTreeRelease,
      intent: 'terminal',
    })
    const archive = archivedClonePath(result.detail)
    expect(result.outcome).toBe('released')
    expect(existsSync(join(archive, '.git', 'modules', 'nested', 'HEAD'))).toBe(true)
  } finally {
    cleanFixture(fixture.repo, fixture.nestedSource)
  }
})
