// concern: architecture-manifest
/** Worker-gate module allowlists, kept outside the root manifest to preserve its file ceiling. */
import { dirname, normalize } from 'node:path'

type GateModule = { file: string; allowed: string[] }

export type GateBoundarySpec = GateModule & { name: string; reason: string }

const module = (file: string, allowed: string[]): GateModule => ({
  file,
  allowed: allowed.map((target) =>
    target.startsWith('.') ? normalize(`${dirname(file)}/${target}`) : target,
  ),
})

export const gateModules: GateModule[] = [
  module('orchestrator/src/collect/run-artifact-wait-adapter.ts', [
    '../run/run-artifact-markers.ts',
    './run-artifact-wait.ts',
  ]),
  module('orchestrator/src/collect/run-artifact-wait.ts', []),
  module('orchestrator/src/run/run-artifact-markers.ts', [
    'node:fs',
    'node:path',
    '../../../shared/state-directory.ts',
  ]),
  module('orchestrator/src/collect/worker-check-presentation.ts', [
    'bun:sqlite',
    '../gate/worker-check-omissions.ts',
    '../gate/worker-check-result.ts',
    '../gate/worker-check-verdict.ts',
    './result-output.ts',
  ]),
  module('orchestrator/src/collect/result-output.ts', [
    '../gate/gate-decision.ts',
    '../run/run-test-outcome.ts',
  ]),
  module('orchestrator/src/gate/gate-decision.ts', [
    '../../../shared/brand.ts',
    './worker-check-verdict.ts',
  ]),
  module('orchestrator/src/gate/gate-checkout.ts', [
    '../../../shared/brand.ts',
    '../../../shared/git-path-list.ts',
    'node:child_process',
    'node:fs',
    'node:path',
    './gate-decision.ts',
    '../../../shared/git.ts',
    '../../../shared/bounded-process.ts',
  ]),
  module('orchestrator/src/gate/gate-broker.ts', [
    '../../../shared/check-execution.ts',
    '../../../shared/git.ts',
    '../../../shared/git-path-list.ts',
    '../../../shared/run-process-marker.ts',
    'node:child_process',
    'node:fs',
    'node:path',
    '../database/db.ts',
    '../gate-load.ts',
    '../git/fetch-retry.ts',
    '../idle-kill.ts',
    '../issue/issue-shell.ts',
    '../no-follow-file.ts',
    '../project/project-settings.ts',
    '../review/review-target.ts',
    '../resources/main-stack.ts',
    '../run/run-artifacts.ts',
    '../run/run-child-priority.ts',
    '../sandbox/sandbox.ts',
    './gate-check-executions.ts',
    './gate-checkout.ts',
    './gate-decision.ts',
    './gate-index.ts',
    './gate-run.ts',
    './host-slot-wait.ts',
  ]),
  module('orchestrator/src/gate/gate-index.ts', [
    '../git/git-environment.ts',
    './gate-decision.ts',
  ]),
  module('orchestrator/src/gate/host-slot-wait.ts', [
    '../database/db.ts',
    '../events.ts',
    '../gate-load.ts',
  ]),
  module('orchestrator/src/gate/gate-run.ts', [
    '../../../shared/brand.ts',
    'bun:sqlite',
    'node:child_process',
    'node:fs',
    'node:path',
    '../../../shared/check-execution.ts',
    '../../../shared/record-id.ts',
    '../../../shared/git.ts',
    '../caller-classification.ts',
    '../database/db.ts',
    '../worktree/evidence-checkout.ts',
    '../project/projects.ts',
    '../resources/main-stack.ts',
    '../secret-shaped-output.ts',
    './gate-check-executions.ts',
    './gate-checkout.ts',
    './gate-decision.ts',
    './gate-index.ts',
  ]),
  module('orchestrator/src/gate/gate-check-executions.ts', [
    '../../../shared/check-execution.ts',
    '../../../shared/record-id.ts',
    '../../../shared/state-directory.ts',
    'bun:sqlite',
    'node:fs',
    'node:path',
  ]),
  module('orchestrator/src/gate/gate-identifier.ts', [
    'bun:sqlite',
    '../../../shared/record-id.ts',
  ]),
  module('orchestrator/src/gate/gate-passing-lookup.ts', ['bun:sqlite']),
  module('orchestrator/src/gate/gate-passed.ts', [
    '../../../shared/brand.ts',
    'bun:sqlite',
    '../database/db.ts',
    '../git/commit-resolution.ts',
    '../project/projects.ts',
    './gate-passing-lookup.ts',
  ]),
  module('orchestrator/src/gate/gate-result.ts', [
    '../../../shared/brand.ts',
    '../database/db.ts',
    '../project/projects.ts',
    './worker-check-omissions.ts',
  ]),
  module('orchestrator/src/gate/worker-check-omissions.ts', [
    'bun:sqlite',
    '../../../shared/check-execution.ts',
  ]),
  module('orchestrator/src/gate/worker-check-result.ts', [
    'bun:sqlite',
    'node:fs',
    '../../../shared/check-execution.ts',
    './worker-check-omissions.ts',
    './worker-check-verdict.ts',
  ]),
  module('orchestrator/src/gate/worker-check-verdict.ts', ['../../../shared/check-execution.ts']),
]

export const gateBoundarySpecs: GateBoundarySpec[] = [
  {
    name: 'gate-identifier-boundary',
    file: 'orchestrator/src/gate/gate-identifier.ts',
    allowed: ['bun:sqlite', '../../../shared/record-id.ts'],
    reason: 'Keep gate number-or-UUID edge resolution inside the gate identity concern.',
  },
]
