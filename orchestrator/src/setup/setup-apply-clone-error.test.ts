import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { applySetupActions, type SetupProjectService } from './setup-apply.ts'
import type { SetupCommandResult } from './setup-mcp.ts'
import type { SetupAction } from './setup-planner.ts'

const commandResult = (exitCode: number, stderr = ''): SetupCommandResult => ({
  exitCode,
  stdout: '',
  stderr,
  timedOut: false,
  error: null,
})

const temporary: string[] = []
afterEach(() => {
  for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true })
})

const environment = {
  recordSessionPresent: () => false,
  migrateEnvironment: async () => ({ status: 'unchanged' as const, message: null }),
}

test('a failed clone refusal carries git error lines, not its progress lines', async () => {
  const root = mkdtempSync(join(tmpdir(), 'setup-clone-error-'))
  temporary.push(root)
  const target = join(root, 'alpha')
  const hosted = {
    spaceName: 'Team',
    name: 'alpha',
    repository: 'acme/alpha',
    path: target,
    existingTarget: false,
    alreadyLocal: false,
    missingCheckoutMessage: 'alpha is missing',
  }
  const clone: SetupAction = {
    kind: 'clone-project',
    bin: '/bin/gh',
    project: hosted,
    path: target,
  }
  const service: SetupProjectService = {
    add: async () => {},
    fillAbsent: async () => {},
    adoptClonedCheckout: async () => {},
  }
  const withError = await applySetupActions([clone], service, environment, () =>
    commandResult(
      128,
      `Cloning into '${target}'...\nremote: Enumerating objects: 5, done.\nfatal: could not read from remote repository\nPlease make sure you have the correct access rights`,
    ),
  )
  expect(withError[0]?.message).toContain('fatal: could not read from remote repository')
  expect(withError[0]?.message).toContain('correct access rights')
  expect(withError[0]?.message).not.toContain('Cloning into')
  const onlyProgress = await applySetupActions([clone], service, environment, () =>
    commandResult(128, `Cloning into '${target}'...`),
  )
  expect(onlyProgress[0]?.message).toContain('exit code 128')
})
