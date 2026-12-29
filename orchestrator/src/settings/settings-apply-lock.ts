// concern: shared lease for settings application
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { resolveStatePaths, type StateEnvironment } from '../../../shared/state-directory.ts'
import { tryKernelLease } from '../project/project-lock.ts'

export function trySettingsApplyLease(env: StateEnvironment) {
  const directory = resolveStatePaths(env).orchestratorDirectory
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  return tryKernelLease(join(directory, 'settings-apply.lock'), true)
}
