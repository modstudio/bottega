// concern: architecture-manifest
/** Workflow autonomy module allowlists, kept outside the root manifest to preserve its file ceiling. */
import { dirname, normalize } from 'node:path'

type WorkflowAutonomyModule = { file: string; allowed: string[] }

const module = (file: string, allowed: string[]): WorkflowAutonomyModule => ({
  file,
  allowed: allowed.map((target) =>
    target.startsWith('.') ? normalize(`${dirname(file)}/${target}`) : target,
  ),
})

export const workflowAutonomyModules: WorkflowAutonomyModule[] = [
  module('orchestrator/src/workflow/workflow-autonomy-coverage.ts', [
    '../../../shared/refusal.ts',
    './autonomy.ts',
    './workflow-cursor-format.ts',
  ]),
  module('orchestrator/src/workflow/workflows-test.fixture.ts', [
    'bun:sqlite',
    '../database/test-database.fixture.ts',
    './step-catalogue.ts',
    './workflow-seeds.ts',
    './workflow-store.fixture.ts',
    './workflows.ts',
  ]),
  module('orchestrator/src/workflow/workflow-render.ts', [
    '../../../shared/brand.ts',
    './autonomy.ts',
    './workflow-cursor-format.ts',
    './workflow-cursor-trail.ts',
    './workflow-definition.ts',
    './workflow-floor.ts',
    './workflow-handoff-types.ts',
    './workflows.ts',
  ]),
  module('orchestrator/src/workflow/autonomy.ts', [
    '../../../shared/autonomy.ts',
    '../../../shared/ship-to.ts',
  ]),
  module('orchestrator/src/workflow/autonomy-scopes.ts', [
    '../../../shared/bounded-fetch.ts',
    '../../../shared/bounded-process.ts',
    '../../../shared/brand.ts',
    'bun:sqlite',
    '../../../shared/config-client.ts',
    '../../../shared/config-directory.ts',
    '../../../shared/machine-config.ts',
    '../database/db.ts',
    '../project/projects.ts',
    '../config/display-timezone-cache.ts',
    '../config/hosted-config-call-outcome.ts',
    './autonomy.ts',
    './session-context-cache.ts',
    './task-flow-store.ts',
    './step-catalogue.ts',
    './workflow-cursor-autonomy.ts',
  ]),
  module('orchestrator/src/workflow/session-context-cache.ts', [
    'node:fs',
    'node:path',
    '../../../shared/state-directory.ts',
    '../config/atomic-cache-file.ts',
    './autonomy.ts',
  ]),
]
