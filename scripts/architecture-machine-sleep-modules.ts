// concern: architecture-manifest
/** Machine-sleep policy, machine-local adapters, and its command service. */

export const machineSleepModules = [
  {
    file: 'orchestrator/src/machine-sleep/machine-sleep-decision.ts',
    allowed: [],
  },
  {
    file: 'orchestrator/src/machine-sleep/machine-sleep-adapters.ts',
    allowed: [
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
    ],
  },
  {
    file: 'orchestrator/src/machine-sleep/machine-sleep-command.ts',
    allowed: [
      '../../../shared/brand.ts',
      '../../../shared/machine-config.ts',
      './machine-sleep-adapters.ts',
      './machine-sleep-decision.ts',
    ],
  },
] as const
