import { builtinModules } from 'node:module'
import { dirname, normalize } from 'node:path'
import { LOCAL_SQLITE_ADAPTER_PATH } from '../orchestrator/src/database/hosted-table-guard.ts'
import { agentCommandBoundarySpecs } from './architecture-agent-command-boundaries.ts'
import { branchStoreModuleSpecs } from './architecture-branch-store.ts'
import { canonBoundarySpecs } from './architecture-canon-boundaries.ts'
import { cleanupBoundarySpecs } from './architecture-cleanup-boundaries.ts'
import { cleanupOrphanBoundarySpecs } from './architecture-cleanup-orphan-boundaries.ts'
import { closeOutBoundarySpecs } from './architecture-close-out-boundaries.ts'
import { confinementRulingBoundary } from './architecture-confinement-modules.ts'
import { contractBoundarySpecs } from './architecture-contract-boundaries.ts'
import { coreBoundarySpecs } from './architecture-core-modules.ts'
import { databaseBoundarySpecs } from './architecture-database-boundaries.ts'
import { docBoundarySpecs } from './architecture-doc-boundaries.ts'
import { gateBoundarySpecs } from './architecture-gate-modules.ts'
import { healthBoundarySpecs } from './architecture-health-boundaries.ts'
import { hostedHubBoundarySpecs } from './architecture-hosted-hub-boundaries.ts'
import { HUB_UI_ROOT, HUB_VIEWS_ROOT, TYPESCRIPT_TEST_PATH } from './architecture-hub-packages.ts'
import { mcpBoundarySpecs } from './architecture-mcp-boundaries.ts'
import { portBoundarySpecs } from './architecture-port-boundaries.ts'
import { proseBoundarySpecs } from './architecture-prose-modules.ts'
import { recipeBoundarySpecs } from './architecture-recipe-boundaries.ts'
import {
  recordApiBoundaries,
  recordAuthCommandBoundaries,
  recordMachineBoundaries,
  recordReadBoundariesAfterPublish,
  recordReadBoundariesBeforePublish,
  recordSchemaBoundaries,
  recordSyncCommandBoundaries,
} from './architecture-record-boundaries.ts'
import { recordSettingsBoundarySpecs } from './architecture-record-settings-boundaries.ts'
import { reviewBoundarySpecs } from './architecture-review-boundaries.ts'
import { runLifecycleBoundarySpecs } from './architecture-run-lifecycle-boundaries.ts'
import { runLifecycleTypeOnlyBoundarySpecs } from './architecture-run-lifecycle-modules.ts'
import { runLivenessBoundarySpecs } from './architecture-run-liveness.ts'
import { runModuleBoundarySpecs } from './architecture-run-modules.ts'
import { runRetryModuleSpecs } from './architecture-run-retry.ts'
import { runStopBoundarySpecs } from './architecture-run-stop.ts'
import { sessionStartBoundarySpecs } from './architecture-session-start-modules.ts'
import { settingsBoundarySpecs } from './architecture-settings-boundaries.ts'
import { setupModuleSpecs } from './architecture-setup-modules.ts'
import { manifestTypeOnlyImportBoundaries } from './architecture-type-only-boundaries.ts'
import { workflowBoundarySpecs } from './architecture-workflow-boundaries.ts'
import { worktreeBoundarySpecs } from './architecture-worktree-boundaries.ts'

const normalizeTarget = (file: string, target: string) =>
  target.startsWith('.') ? normalize(`${dirname(file)}/${target}`) : target

type DependencyCruiserOptions = ReturnType<
  typeof import('./architecture.ts').dependencyCruiserConfig
>['options']

export const hubBrowserRoots = [HUB_VIEWS_ROOT, HUB_UI_ROOT, 'hub/web'].map((x) => `${x}/src`)

export function hubBrowserNoNodeBuiltinConfig(sharedOptions: DependencyCruiserOptions) {
  const esc = (x: string) => x.replace(/^node:/, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const builtinPath = `^(?:node:.*|(?:${builtinModules.map(esc).join('|')})|bun:.*)$`
  return {
    forbidden: [
      {
        name: 'hub-browser-reaches-no-node-builtin',
        severity: 'error' as const,
        comment: 'Browser hub packages must not reach Node or Bun built-in modules.',
        from: { path: `^(?:${hubBrowserRoots.join('|')})/` },
        to: { path: builtinPath, reachable: true },
      },
    ],
    options: {
      ...sharedOptions,
      tsPreCompilationDeps: false,
      exclude: { path: `${TYPESCRIPT_TEST_PATH}|^hub/web/src/routeTree\\.gen\\.ts$` },
    },
  }
}

export const sqliteAdapterAllowedImporters = [
  {
    path: '^orchestrator/src/(?:doc/context-item-store|question-store/question-store)\\.ts$',
    reason: 'context-item-store.ts and question-store.ts are adapter selectors',
  },
  {
    path: '^orchestrator/src/workflow/(?:task-flow-store|task-flow-local-write)\\.ts$',
    reason: 'task-flow-store.ts and task-flow-local-write.ts select the task-flow adapters',
  },
  {
    path: '^orchestrator/src/record/(?:lifecycle-client-selection|lifecycle-project-references)\\.ts$',
    reason: 'the lifecycle selector constructs the SQLite client only with local authority',
  },
  {
    path: LOCAL_SQLITE_ADAPTER_PATH,
    reason: 'a selector-gated SQLite adapter may compose another SQLite adapter',
    localSqlAllowed: true,
  },
  {
    path: '^orchestrator/src/question-store/question-store-types\\.ts$',
    reason: 'the question port type contract names the SQLite row shape as a type only',
  },
  {
    path: '^orchestrator/src/workflow/task-flow-store-hosted\\.ts$',
    reason: 'the hosted write port names the SQLite write result as a type only',
  },
  {
    path: '^orchestrator/src/workflow/task-flow-store-record\\.ts$',
    reason: 'task-flow-store-record.ts is itself a selector after its hosted verdict check',
  },
  {
    path: '^orchestrator/src/workflow/workflow-cursor-compose\\.ts$',
    reason: 'workflow-cursor-compose.ts calls SQLite only after its hosted early return',
  },
  {
    path: '^orchestrator/src/workflow/workflow-text\\.ts$',
    reason: 'workflow-text.ts calls SQLite only under its not-hosted branch',
  },
  {
    path: '^orchestrator/src/workflow/task-flow\\.ts$',
    reason: 'task-flow.ts calls SQLite only when hosted adoption wrote nothing',
  },
  {
    path: '(?:\\.test|\\.fixture)\\.ts$|^orchestrator/test/',
    reason: 'tests and fixtures own isolated stores',
  },
] as const

const sqliteAdapterImportRule = {
  name: 'sqlite-adapters-have-selector-gated-importers',
  severity: 'error' as const,
  comment: `Local SQLite adapters are imported only through reviewed local-store paths. ${sqliteAdapterAllowedImporters.map(({ reason }) => reason).join('; ')}.`,
  from: {
    path: '^orchestrator/',
    pathNot: sqliteAdapterAllowedImporters.map(({ path }) => path),
  },
  to: { path: LOCAL_SQLITE_ADAPTER_PATH },
}

const taskFlowWriteImportRule = {
  name: 'task-flow-writes-enter-through-save',
  severity: 'error' as const,
  from: {
    path: '^',
    pathNot: [
      '^orchestrator/src/workflow/task-flow-save\\.ts$',
      '(?:\\.test|\\.fixture)\\.ts$|^orchestrator/test/',
    ],
  },
  to: {
    path: '^orchestrator/src/(?:workflow/task-flow-local-write|record/record-task-flow-write-client)\\.ts$',
  },
}

export const sqliteAdapterImportRules = [sqliteAdapterImportRule, taskFlowWriteImportRule]

export const commandStaticHeavyImportRule = {
  name: 'commands-load-heavy-packages-only-from-actions',
  severity: 'error' as const,
  comment:
    'CLI command declarations stay cheap; actions may dynamically load authentication, mail, database adapters, MCP, and sandbox runtime packages when used.',
  from: { path: '^orchestrator/src/commands/' },
  to: {
    path: '(?:^|/)node_modules/(?:better-auth(?:/|$)|@better-auth/|@aws-sdk/client-sesv2(?:/|$)|drizzle-orm(?:/|$)|@modelcontextprotocol/sdk(?:/|$)|@anthropic-ai/sandbox-runtime(?:/|$))',
    dynamic: false,
  },
}

export type ImportBoundary = {
  name: string
  file: string
  allowed: string[]
  typeOnlyAllowed: string[]
  reason: string
}

const boundary = (
  name: string,
  file: string,
  allowed: string[],
  reason: string,
  typeOnlyAllowed: string[] = [],
): ImportBoundary => ({
  name,
  file,
  allowed: allowed.map((target) => normalizeTarget(file, target)),
  typeOnlyAllowed: typeOnlyAllowed.map((target) => normalizeTarget(file, target)),
  reason,
})

type BoundarySpec = Omit<ImportBoundary, 'allowed' | 'typeOnlyAllowed'> & {
  allowed: readonly string[]
  typeOnlyAllowed?: readonly string[]
}

const boundaries = (specs: readonly BoundarySpec[]) =>
  specs.map(({ name, file, allowed, reason, typeOnlyAllowed }) =>
    boundary(name, file, [...allowed], reason, [...(typeOnlyAllowed ?? [])]),
  )

// Each row lists every import its file may use; anything else fails check-architecture.
// Widen a row deliberately, with its reason still true, rather than routing around it.
export const importBoundaries: ImportBoundary[] = [
  ...manifestTypeOnlyImportBoundaries,
  ...boundaries(proseBoundarySpecs),
  ...boundaries(gateBoundarySpecs),
  ...boundaries(runRetryModuleSpecs),
  ...boundaries(runStopBoundarySpecs),
  ...boundaries(runLivenessBoundarySpecs),
  ...boundaries(runLifecycleTypeOnlyBoundarySpecs),
  ...boundaries(runModuleBoundarySpecs),
  ...boundaries(branchStoreModuleSpecs),
  ...boundaries(hostedHubBoundarySpecs),
  boundary(
    'code-commands-boundary',
    'orchestrator/src/code/code-commands.ts',
    ['../../../shared/brand.ts', '../project/projects.ts', './code-search.ts'],
    'Keep code search commands independent of stores, transports, and retrieval internals.',
  ),
  ...boundaries(agentCommandBoundarySpecs),
  boundary(
    'canon-budget-boundary',
    'orchestrator/src/canon/canon-budget.ts',
    [],
    'Keep canon budget policy independent of every adapter and store.',
  ),
  boundary(
    'canon-hydrate-boundary',
    'orchestrator/src/canon/canon-hydrate.ts',
    [
      'node:path',
      './canon-lint.ts',
      './canon-refusals.ts',
      './codex-project-doc.ts',
      './user-canon-home.ts',
    ],
    'Keep canon hydration planning pure and independent of filesystems, stores, commands, and processes.',
  ),
  boundary(
    'canon-lint-boundary',
    'orchestrator/src/canon/canon-lint.ts',
    [
      '../../../shared/brand.ts',
      '../../../shared/canon-frontmatter.ts',
      'node:path',
      'github-slugger',
      '../../../shared/canon-references.ts',
      '../../../shared/ratchet.ts',
      './canon-budget.ts',
      './codex-project-doc.ts',
      '../../../shared/prose/prose-lint.ts',
      '../../../shared/prose/prose-mask.ts',
    ],
    'Keep canon lint decisions pure and independent of filesystems, stores, commands, and processes.',
  ),
  boundary(
    'canon-write-gate-boundary',
    'orchestrator/src/canon/canon-write-gate.ts',
    [
      'node:path',
      './canon-hydrate.ts',
      './canon-lint.ts',
      './canon-load.ts',
      './user-canon-home.ts',
    ],
    'Keep canon write decisions pure and independent of filesystems, stores, commands, and processes.',
  ),
  ...canonBoundarySpecs,
  ...healthBoundarySpecs,
  ...settingsBoundarySpecs,
  boundary(
    'checkout-identity-boundary',
    'orchestrator/src/git/checkout-identity.ts',
    [
      'node:fs',
      'node:path',
      '../../../shared/bounded-process.ts',
      './git-environment.ts',
      '../project/projects.ts',
    ],
    'Keep checkout addressing independent of databases and lifecycle policy.',
  ),
  boundary(
    'cleanup-boundary',
    'orchestrator/src/cleanup/cleanup.ts',
    [
      '../../../shared/brand.ts',
      '../../../shared/refusal.ts',
      'node:fs',
      'node:path',
      '../branch/branch-ref-guard.ts',
      '../database/db.ts',
      '../refusal-error.ts',
      '../resources/docker-resources.ts',
      '../evidence/evidence-query.ts',
      '../git/git-environment.ts',
      '../project/project-lock.ts',
      '../project/projects.ts',
      '../resources/resource-claims.ts',
      '../resources/resource-ownership.ts',
      '../run/run-authority.ts',
      '../worktree/worktree-attribution.ts',
      '../worktree/worktree-remove.ts',
      '../worktree/worktree-types.ts',
      './branch-deletion-provenance.ts',
      './discard-worktree-absence.ts',
    ],
    'Keep cleanup independent of transports, routing, reviews, contracts, the CLI, and durable execution.',
    ['../synchronous-result.ts'],
  ),
  ...boundaries(cleanupBoundarySpecs),
  ...boundaries(cleanupOrphanBoundarySpecs),
  ...boundaries(sessionStartBoundarySpecs),

  ...boundaries(closeOutBoundarySpecs),
  confinementRulingBoundary,
  ...boundaries(contractBoundarySpecs),
  ...databaseBoundarySpecs,
  boundary(
    'dispatch-commands-boundary',
    'orchestrator/src/dispatch/dispatch-commands.ts',
    [
      '../../../shared/brand.ts',
      'node:fs',
      './dispatch-preflight.ts',
      './execution-requirement.ts',
      './keyed-run-cursor-admission.ts',
      './probe-launch-overrides.ts',
      './review-lens-prompt.ts',
      '../enforcement/enforcement-resolution.ts',
      '../jobs/jobs.ts',
      '../lens/lenses.ts',
      '../lifecycle/tree-creation-admission.ts',
      '../project/projects.ts',
      '../route/failover.ts',
      '../mcp/mcp-preflight.ts',
      './task-key-admission.ts',
    ],
    'Keep dispatch command adapters independent of transports, routing, worktrees, the CLI, and reviews.',
    ['./review-memory.ts', '../review/review-role.ts', '../review/review-target.ts'],
  ),
  boundary(
    'task-key-admission-boundary',
    'orchestrator/src/dispatch/task-key-admission.ts',
    ['../../../shared/brand.ts'],
    'Keep task-key admission a pure decision over tracker lookup evidence.',
  ),
  boundary(
    'execution-requirement-boundary',
    'orchestrator/src/dispatch/execution-requirement.ts',
    ['../../../shared/brand.ts'],
    'Keep execution requirement admission a pure decision over declared execution and tree kind.',
  ),
  boundary(
    'dispatch-preflight-boundary',
    'orchestrator/src/dispatch/dispatch-preflight.ts',
    [
      '../../../shared/brand.ts',
      '../git/checkout-identity.ts',
      '../database/db.ts',
      '../git/git-environment.ts',
      '../jobs/jobs.ts',
      '../lens/lenses.ts',
      '../project/project-settings.ts',
      '../project/projects.ts',
      '../refusal-error.ts',
      '../review/review-target.ts',
      '../worktree/worktree-caller.ts',
      '../worktree/worktree-preflight.ts',
      '../worktree/worktree-seed.ts',
      '../worktree/worktree-template.ts',
      '../../../shared/refusal.ts',
    ],
    'Keep dispatch admission independent of transports, routing, and contracts.',
    ['../../../shared/machine-config.ts'],
  ),
  boundary(
    'review-lens-prompt-boundary',
    'orchestrator/src/dispatch/review-lens-prompt.ts',
    [],
    'Keep review-lens prompt composition a pure decision over lens text and supplied prompt.',
    ['./review-memory.ts', '../database/review-lens-input-artifact.ts'],
  ),
  ...boundaries(docBoundarySpecs),
  boundary(
    'doc-write-identity-boundary',
    'orchestrator/src/doc/doc-write-identity.ts',
    ['../record/record-session.ts', './doc-article-fields.ts', './doc-revision-store.ts'],
    'Keep cached record identity resolution at the document write composition boundary.',
  ),
  boundary(
    'doc-lint-boundary',
    'orchestrator/src/doc/doc-lint.ts',
    [
      '../../../shared/brand.ts',
      '../../../shared/docs.ts',
      '../../../shared/prose/prose-lint.ts',
      '../canon/canon-lint.ts',
    ],
    'Keep document lint decisions pure and independent of filesystems, stores, commands, and processes.',
  ),
  boundary(
    'local-doc-revisions-boundary',
    'orchestrator/src/doc/doc-revision-store.ts',
    [
      'bun:sqlite',
      '../../../shared/docs.ts',
      '../../../shared/refusal.ts',
      '../database/db.ts',
      '../database/entity-number.ts',
      './doc-audiences-codec.ts',
      './doc-local-resolver.ts',
      './doc-read-store.ts',
      './doc-subjects.ts',
      './doc-revision-conflict.ts',
      './doc-write-allowed.ts',
    ],
    'Keep local revision ordering and compare-and-set facts independent of hosted transport and CLI.',
  ),
  boundary(
    'doc-write-allowed-boundary',
    'orchestrator/src/doc/doc-write-allowed.ts',
    [
      '../../../shared/brand.ts',
      '../../../shared/inject-doc-size.ts',
      '../canon/canon-hydrate.ts',
      '../canon/canon-write-gate.ts',
      '../canon/pack-budget.ts',
      '../canon/pack-content.ts',
      '../canon/canon-lint.ts',
      '../settings/settings.ts',
      '../../../shared/docs.ts',
      '../../../shared/refusal.ts',
      '../../../shared/user-canon-home.ts',
      '../refusal-override/refusal-override-policy.ts',
      './doc-lint.ts',
      './doc-generator.ts',
    ],
    'Keep document write decisions independent of stores, HTTP, filesystems, and CLI.',
  ),
  boundary(
    'duel-boundary',
    'orchestrator/src/score/duel.ts',
    [
      '../../../shared/record-id.ts',
      '../database/db.ts',
      '../evidence/evidence-query.ts',
      '../refusal-error.ts',
      '../../../shared/refusal.ts',
      './score.ts',
    ],
    'Enforce the duel concern boundary.',
  ),
  boundary(
    'epic-commands-boundary',
    'orchestrator/src/epic/epic-commands.ts',
    ['./epic.ts'],
    'Keep epic command adapters independent of the run nucleus and the CLI: they compose concern modules for one verb and own no lifecycle.',
  ),
  boundary(
    'evidence-boundary',
    'orchestrator/src/evidence/evidence.ts',
    [
      '../contract/contract.ts',
      '../mcp/mcp-preflight.ts',
      '../review/review-lens-provenance.ts',
      '../review/review-triage.ts',
    ],
    'Keep evidence assessment independent of execution and transaction ownership.',
    ['bun:sqlite', '../outcome.ts', '../review/review.ts'],
  ),
  boundary(
    'evidence-query-boundary',
    'orchestrator/src/evidence/evidence-query.ts',
    [
      '../database/db.ts',
      '../failure/failure.ts',
      '../run/synthetic-lifecycle-job.ts',
      './pending-score-sql.ts',
      'bun:sqlite',
    ],
    'Enforce the evidence-query concern boundary.',
  ),
  boundary(
    'failover-boundary',
    'orchestrator/src/route/failover.ts',
    [
      '../../../shared/brand.ts',
      '../agent/agent-registry.ts',
      '../database/db.ts',
      'bun:sqlite',
      '../mcp/mcp-preflight.ts',
      '../run/resume-tree.ts',
      '../run/question-open.ts',
      '../question-store/question-store-read.ts',
    ],
    'Keep failover independent of execution transports, contracts, and worktrees.',
    [
      '../run/continuation-message.ts',
      '../lifecycle/tree-creation-admission.ts',
      '../run/run-types.ts',
      '../review/review-role.ts',
      '../review/review-target.ts',
      './route.ts',
      '../dispatch/probe-launch-overrides.ts',
      '../database/review-lens-input-artifact.ts',
    ],
  ),
  boundary(
    'failure-commands-boundary',
    'orchestrator/src/failure/failure-commands.ts',
    ['../database/db.ts', './failure.ts', '../run/run-authority.ts'],
    'Allow failure commands to inspect run-chain shape only to select turns or childless roots, while the caller callback owns roll-up; keep them independent of routing, transports, the CLI, and worktrees.',
  ),
  boundary(
    'health-commands-boundary',
    'orchestrator/src/health/health-commands.ts',
    ['../../../shared/orch-contract.ts', '../database/db.ts', './health.ts'],
    'Keep health command adapters independent of runs, routing, transports, the CLI, and worktrees.',
  ),
  boundary(
    'isolation-boundary',
    'orchestrator/src/worktree/worktree.ts',
    [
      'node:fs',
      '../database/db.ts',
      '../host-load-sample.ts',
      '../recipe/recipe-snapshot.ts',
      './worktree-create.ts',
      './worktree-readonly.ts',
      './provisioning-measurement.ts',
      '../project/projects.ts',
      '../resources/main-stack.ts',
      './worktree-types.ts',
      './worktree-provision.ts',
    ],
    'Keep the isolation module independent of run policy and lifecycle concerns.',
  ),
  boundary(
    'issue-report-fields-boundary',
    'orchestrator/src/issue/issue-report-fields.ts',
    [],
    'Keep issue report field decisions pure and independent of adapters.',
  ),
  boundary(
    'job-commands-boundary',
    'orchestrator/src/jobs/job-commands.ts',
    ['./jobs.ts'],
    'Keep job catalogue command adapters independent of the run nucleus and the CLI: they compose concern modules for one verb and own no lifecycle.',
  ),
  boundary(
    'judgment-boundary',
    'orchestrator/src/judgment.ts',
    [
      '../../shared/brand.ts',
      'node:fs',
      '../../shared/record/schema.ts',
      './caller-classification.ts',
      './database/db.ts',
      './evidence-exclusion.ts',
      './failure/failure.ts',
      './judgment-closeout-refusal.ts',
      './jobs/job-fidelity.ts',
      './score/duel.ts',
      './jobs/jobs.ts',
      './record/machine-identity.ts',
      './review/review-capture-refusal.ts',
      './review/review-duplicate-link.ts',
      './review/review-finding-lookup.ts',
      './review/review.ts',
      './review/review-outbox.ts',
      './review/review-triage.ts',
      './review/review-vocabulary.ts',
      './run/run-authority.ts',
      './run/run-root-rollup.ts',
      './run/synthetic-lifecycle-job.ts',
      './score/score.ts',
      './score/score-missing.ts',
      './score/score-outbox.ts',
      './score/score-verdict-record.ts',
      './verdict/verdict-rules.ts',
    ],
    'Keep judgment independent of transports, worktrees, routing, the CLI, durable execution, dispatch, and cleanup.',
  ),
  ...recordMachineBoundaries,
  ...mcpBoundarySpecs,
  boundary(
    'metric-commands-boundary',
    'orchestrator/src/metric/metric-commands.ts',
    ['../../../shared/brand.ts', './metric.ts'],
    'Keep metric command adapters independent of the run nucleus and the CLI: they compose concern modules for one verb and own no lifecycle.',
  ),
  boundary(
    'monitor-commands-boundary',
    'orchestrator/src/monitor/monitor-commands.ts',
    [
      'node:crypto',
      'node:fs',
      'node:path',
      '../../../shared/install-root.ts',
      '../../../shared/runtime-assets.ts',
      '../../../shared/monitor-capability.ts',
      '../../../shared/process-identity.ts',
      '../caller-classification.ts',
      '../database/db.ts',
      '../canon/evals.ts',
      './monitor.ts',
      './monitor-standing-condition-announcement.ts',
      './monitor-notices.ts',
      './monitor-store-write-lock.ts',
      './monitor-types.ts',
    ],
    'Keep monitor command adapters independent of the run nucleus and the CLI: they compose concern modules for one verb and own no lifecycle.',
  ),
  boundary(
    'outcome-boundary',
    'orchestrator/src/outcome.ts',
    ['../../shared/brand.ts', './ask/worker-question.ts'],
    'Keep outcome decisions and interpretation independent of lifecycle concerns.',
  ),
  ...boundaries(portBoundarySpecs),
  boundary(
    'record-api-client-port-boundary',
    'orchestrator/src/record/record-api-client-port.ts',
    ['./record-api-client-paths.ts', './record-catalogue-contract.ts', './record-port-contract.ts'],
    'Keep the port HTTP client dependent only on its transport contract.',
  ),
  boundary(
    'record-cache-port-boundary',
    'orchestrator/src/record/record-cache-port.ts',
    [
      'bun:sqlite',
      '../database/db.ts',
      '../database/tolerant-delete.ts',
      './record-api-client.ts',
      './record-cache-cursor.ts',
      './record-cursor.ts',
      './record-port-contract.ts',
    ],
    'Keep port cache reconciliation separate from hosted SQL and port command policy.',
  ),
  ...recordSchemaBoundaries,
  boundary(
    'project-list-json-boundary',
    'orchestrator/src/project/project-list-json.ts',
    ['./declared-project-space.ts', './projects.ts'],
    'Keep the published project-register mapping beside the register concern.',
  ),
  boundary(
    'project-commands-boundary',
    'orchestrator/src/project/project-commands.ts',
    [
      '../../../shared/brand.ts',
      '../../../shared/project-trunk.ts',
      '../../../shared/record-id.ts',
      '../../../shared/refusal.ts',
      '../../../shared/removal-report.ts',
      'node:fs',
      '../database/db.ts',
      '../lens/lenses.ts',
      '../refusal-error.ts',
      '../refusal-override/refusal-override-pass.ts',
      '../refusal-override/refusal-override-policy.ts',
      '../project-space-cache.ts',
      '../project-space.ts',
      '../record/record-cache-catalogues.ts',
      '../record/record-command-space.ts',
      './project-command-space.ts',
      '../../../shared/command-space.ts',
      '../mcp/mcp-credential-literal.ts',
      '../mcp/mcp-probe.ts',
      './project-add-decision.ts',
      './project-add-record.ts',
      './project-fill-space.ts',
      './project-fill-space-decision.ts',
      './project-hosted-list.ts',
      './project-hosted-write.ts',
      './project-record-identity.ts',
      './project-list-json.ts',
      './project-relink.ts',
      './project-rename.ts',
      './project-registration.ts',
      './project-set-space.ts',
      './project-settings-patch.ts',
      './project-settings.ts',
      './project-settings-refusals.ts',
      './project-step-settings.ts',
      './project-visibility.ts',
      './project-visibility-credential.ts',
      './project-visibility-record.ts',
      './projects.ts',
      '../worktree/worktree-lifecycle.ts',
      '../worktree/worktree-template.ts',
    ],
    'Keep project commands independent of runs, routing, transports, reviews, the CLI, and worktrees by value.',
  ),
  boundary(
    'prompt-retarget-boundary',
    'orchestrator/src/dispatch/prompt-retarget.ts',
    ['../git/checkout-identity.ts'],
    'Keep prompt retargeting independent of database, transport, contract, and routing concerns.',
  ),
  boundary(
    'recalibration-boundary',
    'orchestrator/src/score/recalibration.ts',
    [
      'node:fs',
      'node:readline/promises',
      '../../../shared/record-id.ts',
      './agreement.ts',
      '../database/db.ts',
      '../jobs/jobs.ts',
      '../verdict/verdict-rules.ts',
      './score.ts',
      'node:stream',
    ],
    'Keep recalibration independent of transports, worktrees, routing, the CLI, durable execution, dispatch, and cleanup.',
  ),
  ...coreBoundarySpecs,
  ...recipeBoundarySpecs,
  ...recordApiBoundaries.slice(0, 1),
  boundary(
    'record-api-projects-boundary',
    'orchestrator/src/record/record-api-projects.ts',
    [
      '../../../shared/record-paging-contract.ts',
      '../../../shared/record-project-contract.ts',
      'hono',
      'zod',
      './record-auth.ts',
      './record-cursor.ts',
      './record-project-purge-contract.ts',
      './record-projects.ts',
    ],
    'Keep hosted project routes independent of SQL and local execution.',
  ),
  boundary(
    'record-api-releases-boundary',
    'orchestrator/src/record/record-api-releases.ts',
    ['hono', 'zod', './record-auth.ts', './record-cursor.ts', './record-release-reading.ts'],
    'Keep hosted release routes independent of SQL and local release execution.',
    ['./record-releases.ts'],
  ),
  ...recordSettingsBoundarySpecs,
  ...recordApiBoundaries.slice(1),
  ...recordAuthCommandBoundaries,
  boundary(
    'record-cache-boundary',
    'orchestrator/src/record/record-cache.ts',
    [
      '../../../shared/docs.ts',
      '../../../shared/record/schema.ts',
      '../../../shared/record-space-membership.ts',
      '../../../shared/record-remedies.ts',
      '../../../shared/record-api-url.ts',
      '../database/db.ts',
      '../database/tolerant-delete.ts',
      '../doc/doc-audiences-codec.ts',
      '../project-space-cache.ts',
      '../project-space.ts',
      '../project/projects.ts',
      '../project/declared-record-space.ts',
      '../subject/subjects.ts',
      './record-api-client.ts',
      './record-auth.ts',
      './record-cache-cursor.ts',
      './record-cache-doc-deferrals.ts',
      './record-cache-feed.ts',
      './record-cache-lens.ts',
      './record-cache-port.ts',
      './record-cache-projects.ts',
      './record-cache-workflow.ts',
      './record-cache-ownership.ts',
      './record-doc-list-shape.ts',
      './record-cursor.ts',
      './record-project-destination.ts',
      './record-routing-pool.ts',
      './record-session.ts',
      'bun:sqlite',
    ],
    'Enforce the record-cache concern boundary.',
  ),
  ...recordReadBoundariesBeforePublish,
  boundary(
    'record-publish-boundary',
    'orchestrator/src/record/record-publish.ts',
    [
      '../agent/agent-commands.ts',
      '../health/health-commands.ts',
      '../jobs/job-commands.ts',
      './machine-identity.ts',
      './record-api-client.ts',
      './record-snapshots.ts',
      './record-write-destination.ts',
      '../state/serve.ts',
    ],
    'Enforce that snapshot publishing composes only the existing view services and record client.',
  ),
  boundary(
    'record-push-docs-boundary',
    'orchestrator/src/record/record-push-docs.ts',
    [
      '../../../shared/docs.ts',
      '../../../shared/record/schema.ts',
      '../../../shared/record-remedies.ts',
      '../database/db.ts',
      '../doc/doc-audiences-codec.ts',
      './record-api-client.ts',
      './record-doc-transport-contract.ts',
      '../doc/doc-write-allowed.ts',
      '../project/projects.ts',
      './record-project-destination.ts',
      './record-project-destination-client.ts',
    ],
    'Enforce the record-push-docs concern boundary.',
  ),
  ...recordReadBoundariesAfterPublish,
  ...recordSyncCommandBoundaries,
  boundary(
    'record-sync-boundary',
    'orchestrator/src/record/record-sync.ts',
    [
      '../../../shared/brand.ts',
      '../../../shared/machine-config.ts',
      '../../../shared/record-space-membership.ts',
      '../../../shared/record-space-request.ts',
      '../../../shared/record-write-space.ts',
      '../../../shared/record-api-url.ts',
      'node:os',
      '../database/db.ts',
      '../project/declared-record-space.ts',
      './brief-injection-outbox.ts',
      './context-review-outbox.ts',
      './hook-emission-outbox.ts',
      './install-binding-write.ts',
      './record-history-upload.ts',
      './landing-outbox.ts',
      './machine-identity.ts',
      './machine-name.ts',
      './outbox-dependency.ts',
      './outbox-quarantine.ts',
      './outbox-read.ts',
      './outbox-supersession.ts',
      './outbox-contention-repair.ts',
      './record-cache.ts',
      './record-api-client.ts',
      './record-built-ins-identity.ts',
      './record-sync-batch.ts',
      './record-sync-contract.ts',
      './record-sync-result-decision.ts',
      './record-sync-review-funnel-decision.ts',
      './record-sync-results.ts',
      './record-sync-service.ts',
      './record-sync-types.ts',
      '../workflow/task-flow-backfill.ts',
      '../review/review-outbox.ts',
      '../release/release-outbox.ts',
      '../run/run-outbox.ts',
      '../score/score-outbox.ts',
      'bun:sqlite',
    ],
    'Enforce the record-sync concern boundary.',
  ),
  boundary(
    'score-sync-boundary',
    'orchestrator/src/record/score-sync.ts',
    [
      'bun',
      'drizzle-orm/bun-sql',
      '../../../shared/record/schema-run.ts',
      '../verdict/verdict-payload.ts',
      './record-sync-contract.ts',
      './record-verdicts.ts',
    ],
    'Keep hosted score validation and upsert together.',
  ),
  boundary(
    'record-review-read-boundary',
    'orchestrator/src/record/record-review-read.ts',
    ['../../../shared/record-timestamp.ts', './record-value-conversions.ts'],
    'Keep hosted review-read value mapping independent of record delivery.',
  ),
  boundary(
    'record-review-values-boundary',
    'orchestrator/src/record/record-review-values.ts',
    ['../../../shared/record-timestamp.ts', './record-value-conversions.ts'],
    'Keep hosted review value mapping independent of record delivery.',
  ),
  ...boundaries(reviewBoundarySpecs),
  boundary(
    'routing-commands-boundary',
    'orchestrator/src/route/routing-commands.ts',
    [
      '../../../shared/brand.ts',
      '../score/agreement.ts',
      '../score/duel.ts',
      '../state/guide.ts',
      '../lens/lenses.ts',
      '../project/projects.ts',
      './prompt-size-bucket.ts',
      './route-candidate.ts',
      './route.ts',
      './route-selection.ts',
      './routing-backtest.ts',
      './route-cost-backtest-adapter.ts',
    ],
    'Keep routing command adapters independent of runs, transports, the CLI, and worktrees; the cost backtest adapter deliberately depends on review landed-diff size classes.',
  ),
  ...runLifecycleBoundarySpecs,
  boundary(
    'score-boundary',
    'orchestrator/src/score/score.ts',
    [],
    'Enforce the score concern boundary.',
  ),
  boundary(
    'score-missing-boundary',
    'orchestrator/src/score/score-missing.ts',
    ['../../../shared/brand.ts', '../review/review-vocabulary.ts', './score.ts'],
    'Keep the missing-score decision independent of adapters and state.',
  ),
  ...boundaries(setupModuleSpecs),
  boundary(
    'store-hooks-boundary',
    'orchestrator/src/runtime/store-hooks.ts',
    [
      '../database/db.ts',
      '../database/hosted-table-guard.ts',
      '../evidence/evidence-query.ts',
      '../review/review-round-backfill.ts',
      '../record/record-session.ts',
      '../record/record-write-authority.ts',
      '../run/run-liveness.ts',
      '../run/shared-git-config-run.ts',
      '../workflow/workflow-seeds.ts',
      '../lens/lens-seeds.ts',
    ],
    'Enforce the store-hooks concern boundary.',
  ),
  boundary(
    'task-branch-boundary',
    'orchestrator/src/branch/task-branch.ts',
    [
      '../../../shared/brand.ts',
      '../../../shared/refusal.ts',
      '../git/checkout-identity.ts',
      '../database/db.ts',
      '../git/git-environment.ts',
      '../lineage/lineage-git.ts',
      '../refusal-error.ts',
      './merged-pull-request.ts',
      '../project/projects.ts',
      '../resources/resource-claims.ts',
      '../review/review-evidence-sql.ts',
      './branch-state.ts',
      './branch-trunk-tip.ts',
      '../run/run-status.ts',
      '../worktree/worktree-types.ts',
      '../../../shared/bounded-process.ts',
    ],
    'Keep task branch identity independent of transports, contracts, and routing.',
    ['../run/run-types.ts'],
  ),
  ...boundaries(workflowBoundarySpecs),
  boundary(
    'workflow-built-ins-boundary',
    'orchestrator/src/workflow/workflow-built-ins.ts',
    [
      '../../../shared/brand.ts',
      '../../../shared/lifecycle-stages.ts',
      './workflow-floor.ts',
      './workflow-step-sequences.ts',
    ],
    'Keep shared built-in workflow definitions independent of stores and hosted transports.',
    ['./autonomy.ts'],
  ),
  boundary(
    'workflows-boundary',
    'orchestrator/src/workflow/workflow-seeds.ts',
    [
      '../../../shared/brand.ts',
      '../../../shared/record-id.ts',
      '../database/db.ts',
      '../review/review-vocabulary.ts',
      '../record/install-binding.ts',
      './step-catalogue.ts',
      './workflow-step-sequences.ts',
      './workflow-built-ins.ts',
      'bun:sqlite',
    ],
    'Keep workflow seeds dependent only on database transactions, review vocabulary, and catalogue validation.',
    ['./autonomy.ts'],
  ),
  ...boundaries(worktreeBoundarySpecs),
]
