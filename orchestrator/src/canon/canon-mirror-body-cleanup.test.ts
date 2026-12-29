import { expect, test } from 'bun:test'
import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { mirrorRepositoryCanon } from './canon-mirror.ts'
import {
  mirrorFixturePort,
  mirrorRepository,
  registerManagedMirror,
} from './canon-mirror-ownership.fixture.ts'

test('the detached checkout and private body file are released after a PR failure', async () => {
  const root = mirrorRepository('cm-body-cleanup')
  let bodyFile = ''
  try {
    await registerManagedMirror(root, 'cm-body-cleanup')
    const port = mirrorFixturePort(root, {
      openPullRequest: (_path, _branch, _title, file) => {
        bodyFile = file
        throw new Error('fixture admission failure')
      },
    })
    const result = await mirrorRepositoryCanon({
      project: 'cm-body-cleanup',
      dryRun: false,
      port,
      noteFailure: async () => {},
    })
    expect(result[0]?.text).toContain('fixture admission failure')
    expect(existsSync(join(root, '.claude', 'worktrees', 'canon-mirror'))).toBe(false)
    expect(existsSync(bodyFile)).toBe(false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
