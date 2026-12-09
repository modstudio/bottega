// concern: architecture-manifest
/** Machine-sleep policy, machine-local adapters, and its command service. */
import { dirname, normalize } from 'node:path'

type MachineSleepModule = { file: string; allowed: string[] }

const module = (file: string, allowed: string[]): MachineSleepModule => ({
  file,
  allowed: allowed.map((target) =>
    target.startsWith('.') ? normalize(`${dirname(file)}/${target}`) : target,
  ),
})

export const machineSleepModules = [
  module('orchestrator/src/machine-sleep/machine-sleep-decision.ts', []),
  module('orchestrator/src/machine-sleep/machine-sleep-adapters.ts', [
    'bun:sqlite',
    'node:fs',
    'node:os',
    'node:path',
    '../../../shared/bounded-process.ts',
    '../../../shared/process-identity.ts',
    '../../../shared/state-directory.ts',
    '../database/db.ts',
    '../events.ts',
    '../question-store/question-store-read.ts',
    '../run/run-alive.ts',
    '../run/run-lease.ts',
    '../run/run-owner-session-liveness.ts',
    './machine-sleep-decision.ts',
  ]),
  module('orchestrator/src/machine-sleep/machine-sleep-command.ts', [
    '../../../shared/brand.ts',
    '../../../shared/machine-config.ts',
    './machine-sleep-adapters.ts',
    './machine-sleep-decision.ts',
  ]),
]
