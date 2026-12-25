import { dirname, normalize } from 'node:path'
import type { ArchitectureModule } from './architecture.ts'

const module = (file: string, allowed: string[]): ArchitectureModule => ({
  file,
  allowed: allowed.map((target) =>
    target.startsWith('.') ? normalize(`${dirname(file)}/${target}`) : target,
  ),
})

export const residueModules: ArchitectureModule[] = [
  module('orchestrator/src/close/run-residue.ts', ['node:path']),
  module('orchestrator/src/close/run-residue-adapter.ts', [
    'bun:sqlite',
    'node:fs',
    '../../../shared/state-directory.ts',
    '../artifact-paths.ts',
    '../contract/contract.ts',
    '../database/database-location.ts',
    '../jobs/jobs.ts',
    '../run-owned-paths.ts',
    './run-residue.ts',
  ]),
  module('orchestrator/src/session/session-run-residue.ts', ['bun:sqlite']),
]
