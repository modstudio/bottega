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

/** Frozen call-site manifest: additions must enter through orchestrator/src/lineage. */
export const lineageCoverageArchitectureRule = {
  moduleRoot: 'orchestrator/src/lineage/',
  baselineSites: 56,
  mergeBaseSites: {
    'orchestrator/src/branch/branch-proof-observer.ts': 1,
    'orchestrator/src/branch/branch-trunk-tip.ts': 1,
    'orchestrator/src/branch/branches.ts': 1,
    'orchestrator/src/branch/merged-pull-request.ts': 1,
    'orchestrator/src/branch/task-branch.ts': 2,
    'orchestrator/src/landing-tree/release-observation.ts': 1,
    'orchestrator/src/pull-request/pr-merge.ts': 1,
    'orchestrator/src/pull-request/pr-release-admission.ts': 1,
    'orchestrator/src/ratchet/ratchet-service.ts': 1,
    'orchestrator/src/recipe/tree-refresh.ts': 1,
    'orchestrator/src/release/live-reading.ts': 1,
    'orchestrator/src/release/release-checkout.ts': 1,
    'orchestrator/src/release/release-required.ts': 2,
    'orchestrator/src/release/release-service.ts': 4,
    'orchestrator/src/review/review-commands.ts': 1,
    'orchestrator/src/review/review-coverage.ts': 3,
    'orchestrator/src/review/review-pins.ts': 1,
    'orchestrator/src/review/review-post-fix.ts': 8,
    'orchestrator/src/review/review-read.ts': 1,
    'orchestrator/src/review/review-target.ts': 2,
    'orchestrator/src/review/same-change-git.ts': 1,
    'orchestrator/src/run/chain-tree-service.ts': 2,
    'orchestrator/src/run/run-diff.ts': 2,
    'orchestrator/src/run/run-retry-workspace.ts': 1,
    'orchestrator/src/session/session-review-verdicts.ts': 1,
    'orchestrator/src/workflow/workflow-floor-evidence-checkout.ts': 3,
    'orchestrator/src/workflow/workflow-promotion-command.ts': 1,
    'orchestrator/src/worktree/trunk-base-choice.ts': 1,
    'orchestrator/src/worktree/worktree-caller.ts': 2,
    'orchestrator/src/worktree/worktree-remove.ts': 2,
    'scripts/check-release-rungs-live.ts': 1,
    'scripts/landing-base.ts': 1,
  },
  localLedgerSites: {
    'orchestrator/src/release/release-required.ts': 3,
    'orchestrator/src/release/release-service.ts': 1,
  },
} as const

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
  module('orchestrator/src/lineage/lineage-decision.ts', []),
  module('orchestrator/src/lineage/lineage-git.ts', [
    '../../../shared/bounded-process.ts',
    '../git/git-environment.ts',
    './lineage-decision.ts',
  ]),
  module('orchestrator/src/lineage/lineage-service.ts', [
    './lineage-decision.ts',
    './lineage-git.ts',
  ]),
  module('orchestrator/src/lineage/lineage-history.ts', [
    '../../../shared/record-id.ts',
    '../database/db.ts',
    './lineage-service.ts',
  ]),
  module('orchestrator/src/lineage/release-lineage-evidence.ts', []),
  module('orchestrator/src/commands/lineage.ts', [
    'commander',
    '../lineage/lineage-decision.ts',
    '../lineage/lineage-history.ts',
    '../lineage/lineage-service.ts',
    './support.ts',
  ]),
  module('orchestrator/src/record/record-api-client-releases.ts', [
    'zod',
    './record-api-client.ts',
  ]),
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
  module('orchestrator/src/git/commit-resolution.ts', ['./git-environment.ts']),
  module('orchestrator/src/git/fetch-retry.ts', []),
  module('orchestrator/src/run/question-open.ts', [
    'bun:sqlite',
    '../question-store/question-store-read.ts',
    './run-chain.ts',
  ]),
  module('orchestrator/src/close/close-out-questions.ts', [
    '../database/db.ts',
    '../run/question-close.ts',
    '../run/run-status.ts',
  ]),
  module('orchestrator/src/close/close-out-lease.ts', [
    '../synchronous-result.ts',
    '../database/db.ts',
    '../run/run-lease.ts',
  ]),
  module('orchestrator/src/close/absent-close-out-residue.ts', [
    '../database/db.ts',
    '../reclaim/reclaim-residue.ts',
  ]),
  module('orchestrator/src/close/absent-tree-close-out.ts', [
    '../git/git-environment.ts',
    '../project/projects.ts',
    '../reclaim/reclaim.ts',
    '../worktree/removal-working-directory.ts',
    '../worktree/worktree.ts',
    '../worktree/worktree-remove.ts',
  ]),
  module('orchestrator/src/close/close-out-release-holds.ts', [
    'node:fs',
    '../database/db.ts',
    '../git/git-environment.ts',
    '../landing-tree/landing-tree.ts',
    '../landing-tree/release-observation.ts',
    '../project/projects.ts',
    '../run/synthetic-lifecycle-job.ts',
  ]),
  module('orchestrator/src/close/close-out-report.ts', [
    '../../../shared/brand.ts',
    '../hook-tree/hook-tree.ts',
    '../landing-tree/landing-tree.ts',
    '../worktree/keep-tree-hold.ts',
  ]),
  module('orchestrator/src/close/close-out-in-flight.ts', [
    'node:fs',
    '../database/db.ts',
    '../config/github-token.ts',
    '../git/git-environment.ts',
    '../jobs/jobs.ts',
    '../landing-tree/landing-tree.ts',
    '../project/projects.ts',
    '../workflow/task-flow-store.ts',
    './close-out-report.ts',
  ]),
  module('orchestrator/src/close/reader-scratch-close-out.ts', [
    '../../../shared/git-path-list.ts',
    'node:fs',
    'node:path',
    '../git/git-environment.ts',
    '../jobs/jobs.ts',
    '../reclaim/reclaim.ts',
    '../run/run-artifacts.ts',
    '../run/run-context-profile.ts',
    '../worktree/worktree-attribution.ts',
    '../worktree/reader-clone-commit-observer.ts',
    './absent-tree-close-out.ts',
    './reader-scratch-release.ts',
  ]),
  module('orchestrator/src/close/reader-scratch-release.ts', []),
  module('orchestrator/src/close/close-out-stop-release.ts', [
    '../cleanup/discard-worktree-absence.ts',
    '../database/db.ts',
    '../jobs/jobs.ts',
    './close-out.ts',
  ]),
  module('orchestrator/src/cleanup/cleanup-sweep-reclaim.ts', [
    'node:fs',
    '../branch/branches.ts',
    '../database/db.ts',
    '../project/projects.ts',
    '../reclaim/reclaim-residue.ts',
    './cleanup.ts',
  ]),
  module('orchestrator/src/cleanup/goose-ledger-sweep.ts', [
    'bun:sqlite',
    'node:fs',
    'node:path',
    '../../../shared/record-id.ts',
    '../database/db.ts',
    '../record/machine-identity.ts',
    '../run/run-artifact-limits.ts',
    '../run/run-artifacts.ts',
    '../run/run-context-profile.ts',
    '../run/run-outbox.ts',
    '../run/run-status.ts',
    '../storage-walk.ts',
    '../transport/transport-goose-context-profile.ts',
  ]),
  module('orchestrator/src/cleanup/claim-reconciliation.ts', [
    'node:fs',
    '../../../shared/process-identity.ts',
    '../branch/branch-ref-guard.ts',
    '../database/db.ts',
    '../git/git-environment.ts',
    '../project/project-lock.ts',
    '../resources/resource-claims.ts',
    '../run/run-lease.ts',
    '../run/run-status.ts',
    '../sandbox/grok-trust.ts',
    './cleanup.ts',
    './cleanup-sweep-decisions.ts',
  ]),
  module('orchestrator/src/evidence/unjudged-expiry.ts', [
    '../../../shared/record/schema.ts',
    '../cleanup/owner-activity.ts',
    '../database/db.ts',
    '../record/machine-identity.ts',
    '../run/run-outbox.ts',
    './pending-score-sql.ts',
  ]),
  module('orchestrator/src/evidence-exclusion.ts', [
    './database/db.ts',
    './evidence/unjudged-expiry.ts',
    './failure/failure.ts',
    './jobs/job-fidelity.ts',
    './record/machine-identity.ts',
    './run/question-close.ts',
    './run/run-authority.ts',
    './run/run-outbox.ts',
    './run/run-status.ts',
    './run/synthetic-lifecycle-job.ts',
    './score/score.ts',
    './score/score-outbox.ts',
    './score/score-verdict-record.ts',
    './verdict/verdict-rules.ts',
  ]),
  module('orchestrator/src/score/score-verdict-record.ts', [
    '../../../shared/record-id.ts',
    '../database/db.ts',
    './score.ts',
  ]),
  ...branchModuleSpecs.map((spec) => module(spec.file, [...spec.allowed])),
  ...agentProbeModules,
  ...pullRequestModuleSpecs.map((spec) => module(spec.file, [...spec.allowed])),
  module('orchestrator/src/branch/branch-settlement.ts', [
    '../database/db.ts',
    '../evidence/evidence-query.ts',
    '../resources/resource-claims.ts',
  ]),
  module('orchestrator/src/runtime/calibration-port.ts', []),
  module('orchestrator/src/agent/capabilities.ts', []),
  module('orchestrator/src/agent/worker-launch-env.ts', []),
  module('orchestrator/src/agent/cli-version.ts', [
    '../../../shared/bounded-process.ts',
    '../../../shared/call-budgets.ts',
  ]),
  module('orchestrator/src/dispatch/task-cli-read.ts', [
    '../project/projects.ts',
    '../workflow/task-read-port.ts',
  ]),
  ...mcpModules,
  module('orchestrator/src/sandbox/codex-mcp-preflight.ts', [
    '../mcp/mcp-tool-list.ts',
    './codex-mcp-scope.ts',
  ]),
  module('orchestrator/src/sandbox/codex-mcp-scope.ts', [
    '../../../shared/brand.ts',
    '../../../shared/self-spawn.ts',
    '../mcp/mcp-probe.ts',
    '../mcp/mcp-tool-list.ts',
    './project-mcp-scope.ts',
  ]),
  module('orchestrator/src/contract/codex-schema.ts', []),
  module('orchestrator/src/contract/codex-mcp-tool.ts', ['../../../shared/brand.ts']),
  module('orchestrator/src/contract/contract-reply.ts', []),
  module('orchestrator/src/contract/contract-reply-validator.ts', [
    '../transport/ajv-validator-loader.ts',
    './contract-reply.ts',
  ]),
  ...recipeModules,
  module('orchestrator/src/hook-tree/hook-tree.ts', [
    '../../../shared/brand.ts',
    '../run/synthetic-lifecycle-job.ts',
  ]),
  ...landingTreeModules.map((spec) => module(spec.file, [...spec.allowed])),
  module('orchestrator/src/worktree/keep-tree-hold.ts', []),
  module('orchestrator/src/agent/model-host.ts', [
    '../../../shared/brand.ts',
    '../../../shared/machine-config.ts',
    '../../../shared/state-directory.ts',
    './agent-registry.ts',
    './agents.ts',
    './capabilities.ts',
    '../database/db.ts',
    '../../../shared/bounded-process.ts',
    '../../../shared/bounded-fetch.ts',
  ]),
  ...workflowAutonomyModules,
  ...workflowCommandModules,
  ...sessionContextModules,
  ...workflowFloorModules,
  ...monitorModules,
  module('orchestrator/src/monitor/monitor-record-tunnel.ts', [
    'node:net',
    '../../../shared/config-client.ts',
    '../../../shared/machine-config.ts',
    '../../../shared/operator-credentials.ts',
    '../../../shared/record-tunnel.ts',
    '../config/operator-credential.ts',
    '../record/record-tunnel-error.ts',
    './monitor-types.ts',
  ]),
  module('orchestrator/src/monitor/monitor-notices.ts', [
    '../../../shared/brand.ts',
    'node:crypto',
    '../board/board-hosted-cache.ts',
    '../board/board-push-service.ts',
    '../board/board-service.ts',
    '../database/db.ts',
    './monitor-conditions.ts',
    './monitor-hosted-pressure.ts',
    './monitor-run-idle-conditions.ts',
    './monitor-types.ts',
    '../review/review-vocabulary.ts',
  ]),
  module('orchestrator/src/stalled-run.ts', []),
  module('orchestrator/src/no-follow-file.ts', ['node:fs']),
  ...mailModules,
  module('hub/src/report-renderer.ts', ['../../shared/compact-number.ts', './measures.ts']),
  module('hub/src/report-delivery.ts', ['./measures.ts', './report-renderer.ts']),
  module('hub/src/report-delivery-hosted.ts', [
    'node:os',
    '@aws-sdk/client-sesv2',
    'bun',
    '../../shared/record/schema.ts',
    './hosted-measures.ts',
    './hosted-report-gather.ts',
    './hosted-tenant.ts',
    './report-delivery.ts',
  ]),
  module('hub/src/hosted-report-gather.ts', [
    '../../shared/interval.ts',
    '../../shared/record/schema-hub.ts',
    './record-bigint.ts',
    './measures.ts',
    './report-delivery.ts',
    './report-renderer.ts',
    './hosted-task-reference.ts',
    './hosted-tenant.ts',
  ]),
  ...sharedModules,
  module('orchestrator/src/check/check-comment-parser-assets.ts', []),
  module('shared/record/schema.ts', ['../brand.ts', '../record-id.ts']),
  module('shared/record/migration-session.ts', []),
  ...settingsModules,
  ...recordModules,
  ...recordOutboxModules,
  ...databaseModules,
  ...reviewModuleSpecs.map((spec) =>
    module(spec.file, [
      ...spec.allowed,
      ...('typeOnlyAllowed' in spec ? spec.typeOnlyAllowed : []),
    ]),
  ),
  module('orchestrator/src/score/score-outbox.ts', [
    '../../../shared/record-id.ts',
    '../../../shared/record/schema.ts',
    '../record/outbox-enqueue.ts',
    '../record/outbox-read.ts',
    '../record/outbox-sanitize.ts',
    '../record/outbox-serialize.ts',
    '../verdict/verdict-payload.ts',
  ]),
  ...projectModules,
  module('orchestrator/src/resources/ref-guard.ts', [
    '../database/db.ts',
    '../filesystem-identity-plan.ts',
    '../../../shared/process-identity.ts',
    '../../../shared/brand.ts',
    '../worktree/worktree-attribution.ts',
    '../git/git-environment.ts',
    '../run/run-status.ts',
    './ref-guard-runtime.ts',
    './resource-claims.ts',
    './worker-hooks.ts',
  ]),
  module('orchestrator/src/resources/ref-guard-runtime.ts', [
    '../../../shared/embedded-assets.ts',
    '../../../shared/runtime-assets.ts',
    '../database/db.ts',
  ]),
  module('orchestrator/src/resources/worker-hooks.ts', [
    '../../../shared/brand.ts',
    '../../../shared/self-spawn.ts',
  ]),
  module('orchestrator/src/reclaim/orphan-process-reclaim.ts', [
    '../../../shared/brand.ts',
    '../../../shared/process-identity.ts',
    '../database/db.ts',
    '../project/projects.ts',
    '../resources/process-inventory.ts',
    '../resources/session-process-anchoring.ts',
  ]),
  module('orchestrator/src/reclaim/reclaim-reader-clone.ts', [
    '../run/run-status.ts',
    '../worktree/worktree-attribution.ts',
  ]),
  module('orchestrator/src/pull-request/pr-merge-required-release.fixture.ts', [
    '../../../shared/record-id.ts',
    '../database/db.ts',
    '../release/release-required.ts',
    '../ship-cleanup/ship-cleanup.ts',
    '../ship-cleanup/ship-cleanup-decision.ts',
  ]),
  ...runLifecycleModules,
  ...reviewModules,
  module('orchestrator/src/transport/ajv-validator.ts', []),
  module('orchestrator/src/transport/ajv-validator-loader.ts', ['./ajv-validator.ts']),
  module('orchestrator/src/transport/acp-trace.ts', [
    'node:child_process',
    'node:fs',
    'node:path',
    'node:stream',
  ]),
  ...confinementModules,
  ...setupModuleSpecs.map((spec) => module(spec.file, [...spec.allowed, ...spec.typeOnlyAllowed])),
  ...spareModules,
  ...machineSleepModules,
  module('orchestrator/src/runtime/standard-calibration.ts', [
    './calibration-port.ts',
    '../review/review-calibration.ts',
  ]),
  module('orchestrator/src/runtime/standard-transports.ts', [
    '../transport/transport-acp.ts',
    '../transport/transport-cli.ts',
  ]),
  module('orchestrator/src/state/statistics.ts', []),
  module('orchestrator/src/hook-tree/tree-commands.ts', [
    '../../../shared/brand.ts',
    './tree.ts',
    '../landing-tree/tree.ts',
    '../project/projects.ts',
    '../workflow/workflow-cursor-binding.ts',
  ]),
  module('orchestrator/src/hook-tree/tree.ts', [
    '../../../shared/brand.ts',
    '../../../shared/record-id.ts',
    'node:crypto',
    'node:fs',
    'node:path',
    '../close/close-out.ts',
    '../database/db.ts',
    '../git/git-environment.ts',
    './hook-tree.ts',
    '../project/projects.ts',
    '../resources/resource-claims.ts',
    '../run/run-lease.ts',
    '../run/run-number.ts',
    '../run/run-terminal-lifecycle-store.ts',
    '../run/synthetic-lifecycle-job.ts',
    '../recipe/tracked-recipe.ts',
    '../worktree/snapshotless-tracked-recipe.ts',
    '../worktree/worktree-create.ts',
    '../worktree/worktree-lifecycle.ts',
    '../worktree/worktree-seed.ts',
    '../worktree/worktree-types.ts',
    '../workflow/workflow-cursor-worktrees.ts',
  ]),
  module('orchestrator/src/workflow/workflow-step-sequences.ts', [
    './step-catalogue-definition.ts',
    './workflow-definition.ts',
  ]),
  module('orchestrator/src/workflow/workflow-shared-promotion.ts', []),
  module('orchestrator/src/workflow/workflow-shared-promotion-store.ts', [
    'bun:sqlite',
    '../database/db.ts',
    '../record/install-binding.ts',
    '../record/record-api-client.ts',
    '../record/record-cache-workflow.ts',
    '../record/record-space.ts',
    '../record/record-workflow-contract.ts',
    './step-catalogue-definition.ts',
    './workflow-definition.ts',
    './workflow-shared-promotion.ts',
  ]),
  ...workflowTreeModules,
  ...worktreeModules,
]

export const modules: ArchitectureModule[] = declaredModules.map((entry) => ({
  ...entry,
  allowed: [...entry.allowed, ...questionPortPublicModules],
}))

export const inversions: { from: string; to: string }[] = [
  { from: 'orchestrator/src/jobs/jobs.ts', to: 'orchestrator/src/agent/agents.ts' },
  { from: 'orchestrator/src/route/route.ts', to: 'orchestrator/src/review/review.ts' },
  { from: 'orchestrator/src/review/review.ts', to: 'orchestrator/src/route/route.ts' },
  { from: 'orchestrator/src/transport/transport.ts', to: 'orchestrator/src/agent/agents.ts' },
  {
    from: 'orchestrator/src/transport/transport.ts',
    to: 'orchestrator/src/transport/transport-cli.ts',
  },
  {
    from: 'orchestrator/src/transport/transport.ts',
    to: 'orchestrator/src/transport/transport-acp.ts',
  },
]

const GUARDED_CONCERN_ROOTS = '^(?:orchestrator/src/|hub/|shared/)'

const allowedCycles: { cycle: string[]; reason: string }[] = []

export const exactArchitecturePath = (path: string) =>
  `^${path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`

function architectureDependencyPath(target: string) {
  if (target.startsWith('node:')) return exactArchitecturePath(target.slice('node:'.length))
  const installedPackageRoots = [
    '(^|/)node_modules/\\.bun/[^/]+/node_modules/',
    '(^|/)node_modules/',
  ]
  if (target === 'bun') return installedPackageRoots.map((root) => `${root}@types/bun/`).join('|')
  if (target.includes(':')) return exactArchitecturePath(target)
  if (REPOSITORY_ROOT_DATA_IMPORTS.some((file) => file === target))
    return exactArchitecturePath(target)
  if (CONCERNS.some((root) => target.startsWith(`${root}/`)) || target.startsWith('shared/')) {
    return exactArchitecturePath(target)
  }
  const [first, second, ...remainder] = target.split('/')
  const packageName = first?.startsWith('@') ? `${first}/${second}` : first!
  const packagePath = first?.startsWith('@') ? remainder : [second, ...remainder].filter(Boolean)
  const escapedPackage = packageName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const escapedPath = packagePath.map((part) => part!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  const unresolved = exactArchitecturePath(target)
  const installed = installedPackageRoots.map((root) => `${root}${escapedPackage}/`)
  if (!escapedPath.length) return installed.join('|')
  const packageSubpath = escapedPath.join('/')
  const installedCandidates = installed.flatMap((root) =>
    Array.from({ length: 5 }, (_, depth) => `${root}${'[^/]+/'.repeat(depth)}${packageSubpath}`),
  )
  const installedResolutions = installedCandidates.flatMap((candidate) => [
    `${candidate}$`,
    `${candidate}\\.[^/]+$`,
    `${candidate}/index$`,
    `${candidate}/index\\.[^/]+$`,
  ])
  return `${installedResolutions.join('|')}|${unresolved}`
}

type ArchitectureRule = {
  name: string
  severity: 'error'
  comment?: string
  from: { path: string; pathNot?: string[] }
  to: {
    path?: string
    pathNot?: string[]
    dependencyTypes?: string[]
    dependencyTypesNot?: string[]
    couldNotResolve?: boolean
    circular?: boolean
    reachable?: boolean
  }
}

const hubWebRouterException = concerns.exceptions[0]!
const hubDataRouterException = concerns.exceptions[1]!
const hubWebAllowedConcernImports = [
  exactArchitecturePath(hubWebRouterException.to),
  '^hub/ui/src/',
  '^hub/data/src/',
  '^hub/site/src/',
  '^hub/util/src/',
  '^hub/views/src/',
]
const { viewDataRule: hubWebViewDataRule, boundaryRules: hubDataBoundaryRules } =
  hubDataArchitectureRules(
    architectureDependencyPath,
    exactArchitecturePath,
    HUB_UI_PACKAGE,
    HUB_DATA_PACKAGE,
    hubDataRouterException,
  )

/** The manifest-owned rule set enforced against every proposed hub source write. */
export function writeTimeArchitectureRules(): ArchitectureRule[] {
  return [
    ...uiArchitectureRules(architectureDependencyPath, HUB_UI_PACKAGE),
    ...viewArchitectureRules(architectureDependencyPath, HUB_VIEWS_PACKAGE),
    ...hubDataBoundaryRules,
    ...hubSiteArchitectureRules(architectureDependencyPath),
    ...hubUtilArchitectureRules(),
    hubWebViewDataRule,
  ]
}

/** Modules that must not reach a runtime they would otherwise import freely. */
function runtimeBoundaryRules() {
  return [
    docLocalReadStoreAuthorityRule(exactArchitecturePath),
    {
      name: 'import-hosted-hub-server-transitive-boundary',
      severity: 'error' as const,
      comment: 'Enforce the hosted hub server concern boundary.',
      from: { path: exactArchitecturePath('hub/src/hosted.ts') },
      to: {
        path: [
          'hub/src/db.ts',
          'hub/src/db/db.ts',
          'hub/src/orch.ts',
          'hub/src/orch/orch.ts',
          'bun:sqlite',
          'node:child_process',
        ]
          .map(architectureDependencyPath)
          .join('|'),
        reachable: true,
      },
    },
    {
      name: 'contract-reply-imports-no-builtins',
      severity: 'error' as const,
      comment: 'The pure reply parser reaches no database, process, file system or clock.',
      from: { path: exactArchitecturePath('orchestrator/src/contract/contract-reply.ts') },
      to: { dependencyTypes: ['core'] },
    },
  ]
}

const activeSpaceResolverRule: ArchitectureRule = {
  name: 'no-active-space-resolver-import',
  severity: 'error',
  comment:
    'Production orchestrator and hub modules may not newly import active-space fallback modules; writes use an owner-routed destination decision.',
  from: {
    path: '^(?:orchestrator|hub)/',
    pathNot: ['(?:\\.test|\\.fixture)\\.ts$|^orchestrator/test/'],
  },
  to: {
    path: [
      'shared/personal-item-space.ts',
      'orchestrator/src/project-space.ts',
      'hub/src/task-project-space.ts',
    ]
      .map(exactArchitecturePath)
      .join('|'),
  },
}

const recordPoolInstallerRule: ArchitectureRule = {
  name: 'record-pool-installer-is-test-only',
  severity: 'error',
  comment: 'Only beside-tests and orchestrator test fixtures may install a record pool.',
  from: {
    path: '^',
    pathNot: ['(?:\\.test|\\.fixture)\\.ts$|^orchestrator/test/'],
  },
  to: {
    path: exactArchitecturePath('orchestrator/test/fixtures/record-pool-injection.ts'),
  },
}

const architectureCycleFiles = [
  ...new Set(allowedCycles.flatMap(({ cycle }) => cycle.slice(0, -1))),
]

const concernCycleRule: ArchitectureRule = {
  name: 'no-new-concern-root-cycles',
  severity: 'error',
  comment: 'Reject cycles that leave and re-enter the concern roots.',
  from: {
    path: GUARDED_CONCERN_ROOTS,
    pathNot: architectureCycleFiles.map(exactArchitecturePath),
  },
  to: { circular: true },
}

const standaloneArchitectureRules = [activeSpaceResolverRule, recordPoolInstallerRule]

const declaredModuleRules: ArchitectureRule[] = modules.map((entry) => ({
  name: `module-${entry.file.replace(/[^a-z0-9]+/gi, '-')}`,
  severity: 'error' as const,
  from: { path: exactArchitecturePath(entry.file) },
  to: {
    dependencyTypes: ['local'],
    pathNot: [...entry.allowed, ...(entry.typeOnlyAllowed ?? [])].map(exactArchitecturePath),
  },
}))

const declaredImportBoundaryRules: ArchitectureRule[] = [
  ...importBoundaries.map((entry) => ({
    name: `import-${entry.name}`,
    severity: 'error' as const,
    comment: entry.reason,
    from: { path: exactArchitecturePath(entry.file) },
    to: {
      pathNot: [...entry.allowed, ...entry.typeOnlyAllowed, ...questionPortPublicModules].map(
        architectureDependencyPath,
      ),
    },
  })),
  ...importBoundaries.flatMap((entry) =>
    entry.typeOnlyAllowed.map((target) => ({
      name: `import-${entry.name}-${target.replace(/[^a-z0-9]+/gi, '-')}-is-type-only`,
      severity: 'error' as const,
      comment: entry.reason,
      from: { path: exactArchitecturePath(entry.file) },
      to: {
        path: architectureDependencyPath(target),
        dependencyTypesNot: ['type-only'],
      },
    })),
  ),
]

export function architectureRules() {
  const forbidden: ArchitectureRule[] = [
    concernIsolationRule(concerns.roots),
    cliCompositionRule(concerns.roots, cliConcernEntries, exactArchitecturePath),
    cliRouteInspectionRule(concerns.roots, exactArchitecturePath),
    ...workflowTaskReadImportRules,
    {
      name: 'shared-is-independent',
      severity: 'error',
      comment: concerns.shared.reason,
      from: { path: '^shared/' },
      to: { path: `^(${concerns.roots.join('|')})/` },
    },
    {
      name: 'hub-web-imports-only-router-type',
      severity: 'error',
      comment: hubWebRouterException.reason,
      from: { path: `^${hubWebRouterException.from}/` },
      to: {
        path: '^hub/(?!web/)',
        pathNot: hubWebAllowedConcernImports,
      },
    },
    {
      name: 'hub-web-router-is-type-only',
      severity: 'error',
      comment: hubWebRouterException.reason,
      from: { path: `^${hubWebRouterException.from}/` },
      to: {
        path: exactArchitecturePath(hubWebRouterException.to),
        dependencyTypesNot: hubWebRouterException.dependencyTypes,
      },
    },
    ...declaredModuleRules,
    ...declaredImportBoundaryRules,
    ...writeTimeArchitectureRules(),
    {
      name: 'import-cli-boundary',
      severity: 'error',
      comment:
        'Keep the bought CLI grammar thin: program.ts and commands/ adapt argv to concern modules and never dispatch through the run nucleus.',
      from: { path: '^orchestrator/src/(?:program\\.ts|commands/)' },
      to: { path: exactArchitecturePath('orchestrator/src/run/run.ts') },
    },
    ...standaloneArchitectureRules,
    configStoreOnePlaceRule(exactArchitecturePath),
    sqliteAdapterImportRule,
    commandStaticHeavyImportRule,
    treeRunScriptArchitectureRule(exactArchitecturePath),
    {
      name: 'import-record-api-server-transitive-boundary',
      severity: 'error',
      comment: 'Enforce the record-api-server concern boundary.',
      from: { path: exactArchitecturePath('orchestrator/src/record/record-api-server.ts') },
      to: {
        path: '^(?:orchestrator/src/(?:database-location|db)\\.ts|bun:sqlite)$',
        reachable: true,
      },
    },
    {
      name: 'import-hosted-report-delivery-no-local-store-transitive-boundary',
      severity: 'error',
      comment: 'Hosted report delivery must render and send without the local SQLite store or git.',
      from: {
        path: [
          'hub/src/report-delivery.ts',
          'hub/src/report-delivery-hosted.ts',
          'hub/src/report-delivery-cli.ts',
        ]
          .map(exactArchitecturePath)
          .join('|'),
      },
      to: {
        path: ['hub/src/db.ts', 'shared/git.ts', 'bun:sqlite']
          .map(architectureDependencyPath)
          .join('|'),
        reachable: true,
      },
    },
    ...runtimeBoundaryRules(),
    ...inversions.map((entry) => ({
      name: `inversion-${entry.from.replace(/[^a-z0-9]+/gi, '-')}-${entry.to.replace(/[^a-z0-9]+/gi, '-')}`,
      severity: 'error' as const,
      from: { path: exactArchitecturePath(entry.from) },
      to: { path: exactArchitecturePath(entry.to) },
    })),
    concernCycleRule,
    ...allowedCycles.flatMap((entry) =>
      entry.cycle.slice(0, -1).map((from, index) => ({
        name: `cycle-exception-${index}-${from.replace(/[^a-z0-9]+/gi, '-')}`,
        severity: 'error' as const,
        comment: entry.reason,
        from: { path: exactArchitecturePath(from) },
        to: {
          pathNot: [exactArchitecturePath(entry.cycle[index + 1]!)],
          circular: true,
        },
      })),
    ),
  ]
  return { forbidden }
}

export function dependencyCruiserConfig() {
  return {
    ...architectureRules(),
    options: {
      tsConfig: { fileName: join(import.meta.dir, '..', 'orchestrator/tsconfig.json') },
      tsPreCompilationDeps: true,
      enhancedResolveOptions: {
        exportsFields: ['exports'],
        conditionNames: ['import', 'require', 'node', 'default', 'types'],
      },
      doNotFollow: { path: 'node_modules' },
      exclude: { path: '^hub/web/src/routeTree\\.gen\\.ts$' },
    },
  }
}
