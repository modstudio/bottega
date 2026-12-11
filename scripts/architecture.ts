import { dirname, join } from 'node:path'
import { CONCERNS } from '../shared/brand.ts'
import { agentProbeModules } from './architecture-agent-probe-modules.ts'
import { boardModules } from './architecture-board-modules.ts'
import {
  commandStaticHeavyImportRule,
  importBoundaries,
  sqliteAdapterImportRule,
} from './architecture-boundaries.ts'
import { branchModuleSpecs } from './architecture-branch-modules.ts'
import { branchStoreModuleSpecs } from './architecture-branch-store.ts'
import { canonModules } from './architecture-canon-modules.ts'
import { cleanupBoundarySpecs } from './architecture-cleanup-boundaries.ts'
import {
  cliCompositionRule,
  cliConcernEntries,
  cliModules,
  cliRouteInspectionRule,
  concernIsolationRule,
} from './architecture-cli.ts'
import { configStoreModules, configStoreOnePlaceRule } from './architecture-config-store-modules.ts'
import { confinementModules } from './architecture-confinement-modules.ts'
import { contextHealthModules } from './architecture-context-health-modules.ts'
import { coreModuleSpecs } from './architecture-core-modules.ts'
import { databaseModules } from './architecture-database-modules.ts'
import { docLocalReadStoreAuthorityRule } from './architecture-doc-boundaries.ts'
import { docModules } from './architecture-doc-modules.ts'
import { enforcementModules } from './architecture-enforcement-modules.ts'
import { focusedTestModules } from './architecture-focused-test-modules.ts'
import { gateModules } from './architecture-gate-modules.ts'
import { hubDataArchitectureRules } from './architecture-hub-data.ts'
import { hubImportModules } from './architecture-hub-import-modules.ts'
import { hubModuleSpecs } from './architecture-hub-modules.ts'
import {
  HUB_DATA_PACKAGE,
  HUB_UI_PACKAGE,
  HUB_VIEWS_PACKAGE,
  hubSiteArchitectureRules,
  hubUtilArchitectureRules,
} from './architecture-hub-packages.ts'
import { identityModules } from './architecture-identity-modules.ts'
import { landingTreeModules } from './architecture-landing-tree.ts'
import { machineSleepModules } from './architecture-machine-sleep-modules.ts'
import { mailModules } from './architecture-mail-modules.ts'
import { mcpModules } from './architecture-mcp-modules.ts'
import { metricModules } from './architecture-metric-modules.ts'
import { monitorModules } from './architecture-monitor-modules.ts'
import { operatorWaitingModules } from './architecture-operator-waiting.ts'
import { projectModules } from './architecture-project-modules.ts'
import { pullRequestModuleSpecs } from './architecture-pull-request.ts'
import { questionCallerModules, questionPortPublicModules } from './architecture-question-port.ts'
import { ratchetModules } from './architecture-ratchet-modules.ts'
import { recipeModules } from './architecture-recipe-modules.ts'
import { recordModules } from './architecture-record-modules.ts'
import { recordOutboxModules } from './architecture-record-outbox-modules.ts'
import { releaseModules } from './architecture-release.ts'
import { retrievalModules } from './architecture-retrieval.ts'
import { reviewModuleSpecs } from './architecture-review-boundaries.ts'
import { reviewModules } from './architecture-review-modules.ts'
import { runLifecycleModules } from './architecture-run-lifecycle-modules.ts'
import { runLivenessModuleSpecs } from './architecture-run-liveness.ts'
import { runModuleSpecs } from './architecture-run-modules.ts'
import { runResumeModuleSpecs } from './architecture-run-resume-modules.ts'
import { runRetryModuleSpecs } from './architecture-run-retry.ts'
import { sessionContextModules } from './architecture-session-context-modules.ts'
import { sessionLossesModules } from './architecture-session-losses-modules.ts'
import { sessionReportModules } from './architecture-session-report-modules.ts'
import { sessionStartBoundarySpecs } from './architecture-session-start-modules.ts'
import { settingsModules } from './architecture-settings-modules.ts'
import { setupModuleSpecs } from './architecture-setup-modules.ts'
import { sharedModules } from './architecture-shared-modules.ts'
import { spareModules } from './architecture-spare-modules.ts'
import { subjectModules } from './architecture-subject-modules.ts'
import { testSubstanceModules } from './architecture-test-substance-modules.ts'
import { treeRunScriptArchitectureRule } from './architecture-tree-run-scripts.ts'
import { typedQuestionModules } from './architecture-typed-question-modules.ts'
import { uiArchitectureRules, viewArchitectureRules } from './architecture-ui-layers.ts'
import { workflowAutonomyModules } from './architecture-workflow-autonomy-modules.ts'
import { workflowTaskReadImportRules } from './architecture-workflow-boundaries.ts'
import { workflowCommandModules } from './architecture-workflow-command-modules.ts'
import { workflowFloorModules } from './architecture-workflow-floor-modules.ts'
import { workflowTreeModules } from './architecture-workflow-tree-modules.ts'
import { worktreeModules } from './architecture-worktree-modules.ts'
import { REPOSITORY_ROOT_DATA_IMPORTS } from './repository-root-data-imports.ts'

export type ArchitectureModule = { file: string; allowed: string[]; typeOnlyAllowed?: string[] }

const module = (file: string, allowed: string[]): ArchitectureModule => ({
  file,
  allowed: allowed.map((target) => (target.startsWith('.') ? join(dirname(file), target) : target)),
})

const concerns = {
  roots: CONCERNS,
  shared: { root: 'shared', reason: 'Shared code may depend on no platform concern.' },
  exceptions: [
    {
      from: 'hub/web',
      to: 'hub/src/trpc/router.ts',
      dependencyTypes: ['type-only'],
      reason: 'The web client imports only the hub router type across the web boundary.',
    },
    {
      from: 'hub/data',
      to: 'hub/src/trpc/router.ts',
      dependencyTypes: ['type-only'],
      reason: 'The hub data client imports only the hub router type across the package boundary.',
    },
    ...cliConcernEntries.map((to) => ({
      from: 'cli',
      to,
      dependencyTypes: ['local'],
      reason: 'The product command composition root imports one declared executable entry.',
    })),
  ],
}

const declaredModules: ArchitectureModule[] = [
  ...configStoreModules,
  ...questionCallerModules,
  module('orchestrator/src/outcome-line.ts', []),
  module('orchestrator/src/workflow/task-flow-store.ts', [
    'bun:sqlite',
    '../record/record-task-flow-contract.ts',
    '../record/record-task-flow-write-contract.ts',
    '../record/record-write-authority.ts',
    './task-flow-store-hosted.ts',
    './task-flow-store-record.ts',
    './task-flow-store-sqlite.ts',
    './task-flow-store-sqlite-write.ts',
    './task-flow-store-methods.ts',
    './task-flow-store-types.ts',
    './workflow-cursor-transition.ts',
  ]),
  module('orchestrator/src/close/close-out-preparation.ts', [
    'node:fs',
    '../../../shared/brand.ts',
    '../../../shared/refusal.ts',
    '../database/db.ts',
    '../record/record-api-client-task-flow.ts',
    '../resources/resource-ownership.ts',
    '../workflow/workflow-cursor-format.ts',
    '../workflow/workflow-cursor-worktrees.ts',
    './absent-tree-close-out.ts',
    './close-out-report.ts',
  ]),
  module('orchestrator/src/workflow/task-flow-store-sqlite-write.ts', [
    'bun:sqlite',
    '../../../shared/brand.ts',
    '../../../shared/record-id.ts',
    '../database/db.ts',
    '../record/record-task-flow-contract.ts',
    '../record/record-task-flow-write-contract.ts',
    '../record/record-task-flow-write-decision.ts',
    './task-flow-decision.ts',
  ]),
  module('orchestrator/src/machine-journal.ts', [
    'zod',
    '../../shared/install-root.ts',
    './database/migration-compatibility.ts',
  ]),
  module('orchestrator/src/commands/machine-journal.ts', [
    'commander',
    '../../../shared/brand.ts',
    '../../../shared/install-root.ts',
    '../database/migrations.ts',
    '../machine-journal.ts',
  ]),
  module('orchestrator/src/commands/machine-store-path.ts', [
    'commander',
    '../../../shared/state-directory.ts',
  ]),
  module('orchestrator/src/commands/launch-agent-refresh.ts', [
    'commander',
    '../../../shared/launch-agent-skip.ts',
    '../../../shared/machine-config.ts',
    '../health/launch-agent-refresh.ts',
    '../setup/setup-schedule-policy.ts',
  ]),
  module('orchestrator/src/commands/release-tree.ts', [
    '../hook-tree/tree.ts',
    '../release/release-at-commit.ts',
  ]),
  module('orchestrator/src/health/launch-agent-refresh.ts', [
    'node:path',
    '../../../shared/install-root.ts',
    '../../../shared/launch-agent-liveness.ts',
    '../../../shared/launchd-owners.ts',
    '../../../shared/schedule-policy.ts',
    '../setup/launchd-owners.ts',
    '../setup/setup-schedule-policy.ts',
    '../setup/setup-schedule-runtime.ts',
    './launch-agent-doctor.ts',
    '../../../shared/bounded-process.ts',
  ]),
  module('orchestrator/src/health/provider-credential-trust-doctor.ts', [
    '../agent/agent-registry.ts',
    '../project/projects.ts',
    '../setup/provider-credential-trust.ts',
    '../setup/provider-credential-trust-notice.ts',
  ]),
  module('orchestrator/src/health/doctor-reporter.ts', []),
  module('orchestrator/src/health/retrieval-doctor.ts', ['./doctor-reporter.ts']),
  module('orchestrator/src/project/project-agent-keys.ts', []),
  module('orchestrator/src/project/project-visibility.ts', [
    '../../../shared/brand.ts',
    '../../../shared/repository-visibility.ts',
    '../../../shared/bounded-process.ts',
  ]),
  module('orchestrator/src/project/project-visibility-credential.ts', [
    '../config-store/runtime.ts',
    '../config/github-token.ts',
    './project-visibility.ts',
  ]),
  module('orchestrator/src/project/project-visibility-record.ts', [
    './project-visibility.ts',
    './projects.ts',
  ]),
  module('orchestrator/src/route/routing-cooldown.ts', [
    'bun:sqlite',
    '../../../shared/brand.ts',
    '../failure/failure.ts',
  ]),
  module('orchestrator/src/route/billing-key-hold.ts', [
    '../../../shared/brand.ts',
    '../failure/failure.ts',
  ]),
  module('orchestrator/src/route/route-candidate.ts', [
    './billing-key-hold.ts',
    './route-cost.ts',
    './route-statistics.ts',
    './subscription-pacing.ts',
  ]),
  module('orchestrator/src/route/route-runtime-eligibility.ts', ['../agent/agents.ts']),
  module('orchestrator/src/route/training-data-eligibility.ts', [
    '../../../shared/brand.ts',
    '../../../shared/repository-visibility.ts',
  ]),
  ...enforcementModules.map((spec) => module(spec.file, [...spec.allowed])),
  ...testSubstanceModules.map((spec) => module(spec.file, [...spec.allowed])),
  ...identityModules,
  ...typedQuestionModules,
  ...hubImportModules.map((spec) => module(spec.file, [...spec.allowed])),
  ...ratchetModules.map((spec) => module(spec.file, [...spec.allowed])),
  ...hubModuleSpecs.map((spec) => module(spec.file, [...spec.allowed])),
  ...boardModules,
  ...releaseModules,
  ...cliModules.map((spec) => module(spec.file, [...spec.allowed])),
  ...retrievalModules,
  ...operatorWaitingModules,
  ...branchStoreModuleSpecs.map((spec) => module(spec.file, [...spec.allowed])),
  ...gateModules,
  ...focusedTestModules,
  ...runModuleSpecs.map((spec) => module(spec.file, [...spec.allowed])),
  ...runResumeModuleSpecs.map((spec) => module(spec.file, [...spec.allowed])),
  ...[...runRetryModuleSpecs, ...runLivenessModuleSpecs].map((spec) =>
    module(spec.file, [...spec.allowed, ...spec.typeOnlyAllowed]),
  ),
  ...coreModuleSpecs.map((spec) => module(spec.file, [...spec.allowed])),
  ...canonModules,
  ...[...cleanupBoundarySpecs, ...sessionStartBoundarySpecs].map((spec) =>
    module(spec.file, [...spec.allowed, ...spec.typeOnlyAllowed]),
  ),
  module('orchestrator/src/doc/doc-search.ts', [
    '../../../shared/bounded-process.ts',
    '../../../shared/self-spawn.ts',
    '../../../shared/orch-contract.ts',
  ]),
  ...docModules,
  ...subjectModules,
  ...metricModules,
  ...contextHealthModules,
  ...sessionLossesModules,
  ...sessionReportModules,
  module('orchestrator/src/code/code-search.ts', [
    '../../../shared/bounded-process.ts',
    '../../../shared/self-spawn.ts',
    '../../../shared/orch-contract.ts',
    '../project/projects.ts',
  ]),

