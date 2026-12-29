import { expect, test } from 'bun:test'
import { rmSync } from 'node:fs'
import { spawnFixtureGitSync } from '../../test/fixtures/spawn.ts'
import { mirrorRepositoryCanon } from './canon-mirror.ts'
import {
  mirrorFixturePort,
  mirrorRepository,
  registerManagedMirror,
} from './canon-mirror-ownership.fixture.ts'

test('a local mirror branch left by an older version is ignored', async () => {
  const root = mirrorRepository('cm-foreign-branch')
  try {
    await registerManagedMirror(root, 'cm-foreign-branch')
    spawnFixtureGitSync(['branch', 'DEV-1002-canon-mirror', 'HEAD'], { cwd: root })
    const port = mirrorFixturePort(root)
    const localTip = spawnFixtureGitSync(['rev-parse', 'refs/heads/DEV-1002-canon-mirror'], {
      cwd: root,
    })
      .stdout.toString()
      .trim()
    const result = await mirrorRepositoryCanon({
      project: 'cm-foreign-branch',
      dryRun: false,
      port,
      noteFailure: async () => {},
    })
    expect(result[0]?.failed).toBe(false)
    expect(
      spawnFixtureGitSync(['rev-parse', 'refs/heads/DEV-1002-canon-mirror'], { cwd: root })
        .stdout.toString()
        .trim(),
    ).toBe(localTip)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
