// concern: architecture-manifest
/** Machine-sleep module allowlists, kept beside the root manifest to preserve its ceiling. */
import { dirname, normalize } from 'node:path'

type MachineSleepModule = { file: string; allowed: string[] }

const module = (file: string, allowed: string[]): MachineSleepModule => ({
  file,
  allowed: allowed.map((target) =>
    target.startsWith('.') ? normalize(`${dirname(file)}/${target}`) : target,
  ),
})

export const machineSleepModules: MachineSleepModule[] = [
  module('orchestrator/src/machine-sleep/hetzner-client.ts', [
    'zod',
    '../../../shared/bounded-fetch.ts',
    '../../../shared/brand.ts',
    '../../../shared/credential-resolution.ts',
    '../../../shared/refusal.ts',
    '../config-store/runtime.ts',
  ]),
  module('orchestrator/src/machine-sleep/machine-resource-labels.ts', [
    '../../../shared/brand.ts',
    '../record/machine-name.ts',
  ]),
  module('orchestrator/src/machine-sleep/machine-label-refresh.ts', [
    '../../../shared/machine-config.ts',
    '../record/machine-identity.ts',
    './hetzner-client.ts',
    './machine-resource-labels.ts',
    './machine-sleep-snapshots.ts',
  ]),
  module('orchestrator/src/machine-sleep/machine-sleep-snapshots.ts', [
    './hetzner-client.ts',
    './machine-resource-labels.ts',
  ]),
  module('orchestrator/src/machine-sleep/machine-sleep-decision.ts', []),
  module('orchestrator/src/machine-sleep/machine-sleep-config.ts', ['../../../shared/brand.ts']),
  module('orchestrator/src/machine-sleep/machine-sleep-adapters.ts', [
    'bun:sqlite',
    'node:fs',
    'node:os',
    'node:path',
    '../../../shared/state-directory.ts',
    '../board/board-presence-sync.ts',
    '../board/board-relay-claude-socket.ts',
    '../database/db.ts',
    '../events.ts',
    '../run/run-liveness.ts',
    './machine-sleep-decision.ts',
  ]),
  module('orchestrator/src/machine-sleep/machine-sleep-command.ts', [
    '../../../shared/brand.ts',
    '../../../shared/machine-config.ts',
    '../../../shared/refusal.ts',
    '../refusal-error.ts',
    './machine-sleep-adapters.ts',
    './machine-sleep-config.ts',
    './machine-sleep-decision.ts',
  ]),
  module('orchestrator/src/machine-sleep/machine-sleep-plan.ts', [
    './hetzner-client.ts',
    './machine-sleep-config.ts',
  ]),
  module('orchestrator/src/machine-sleep/machine-sleep-executor.ts', [
    '../../../shared/brand.ts',
    '../session/session-brief-step.ts',
    './hetzner-client.ts',
    './machine-sleep-config.ts',
    './machine-sleep-decision.ts',
    './machine-sleep-plan.ts',
    './machine-resource-labels.ts',
    './machine-sleep-snapshots.ts',
  ]),
  module('orchestrator/src/machine-sleep/machine-sleep-quiesce.ts', [
    '../../../shared/bounded-process.ts',
    '../../../shared/call-budgets.ts',
    '../../../shared/schedule-policy.ts',
    '../resources/docker-executable.ts',
    './machine-sleep-executor.ts',
  ]),
  module('orchestrator/src/machine-sleep/machine-sleep-failures.ts', [
    'node:fs',
    'node:path',
    'zod',
    '../../../shared/machine-config.ts',
    '../../../shared/state-directory.ts',
    './machine-sleep-decision.ts',
    './machine-sleep-executor.ts',
  ]),
  module('orchestrator/src/machine-sleep/machine-sleep-run.ts', [
    '../../../shared/brand.ts',
    '../../../shared/machine-config.ts',
    '../record/machine-identity.ts',
    '../refusal-error.ts',
    '../session/session-brief-step.ts',
    './hetzner-client.ts',
    './machine-sleep-adapters.ts',
    './machine-sleep-command.ts',
    './machine-sleep-config.ts',
    './machine-sleep-executor.ts',
    './machine-sleep-failures.ts',
    './machine-sleep-quiesce.ts',
  ]),
  module('orchestrator/src/machine-sleep/machine-wake-decision.ts', ['./hetzner-client.ts']),
  module('orchestrator/src/machine-sleep/machine-wake-executor.ts', [
    './hetzner-client.ts',
    '../../../shared/brand.ts',
    './machine-sleep-snapshots.ts',
    './machine-wake-decision.ts',
    './machine-wake-resources.ts',
    './machine-wake-target.ts',
  ]),
  module('orchestrator/src/machine-sleep/machine-wake-run.ts', [
    'node:net',
    '../record/record-api-client.ts',
    './hetzner-client.ts',
    './machine-wake-executor.ts',
    './machine-wake-target.ts',
  ]),
  module('orchestrator/src/commands/machine-power.ts', [
    'commander',
    '../machine-sleep/machine-sleep-command.ts',
    '../machine-sleep/machine-sleep-run.ts',
    '../machine-sleep/machine-wake-command.ts',
    '../machine-sleep/machine-wake-run.ts',
  ]),
  module('orchestrator/src/machine-sleep/machine-wake-command.ts', [
    './machine-wake-executor.ts',
    './machine-wake-target.ts',
  ]),
  module('orchestrator/src/machine-sleep/machine-wake-resources.ts', [
    '../../../shared/brand.ts',
    '../../../shared/record-id.ts',
    './hetzner-client.ts',
    './machine-resource-labels.ts',
    './machine-wake-target.ts',
  ]),
  module('orchestrator/src/machine-sleep/machine-wake-target.ts', [
    '../../../shared/record-id.ts',
    '../record/machine-name-resolution.ts',
    '../record/machine-name.ts',
  ]),
]
