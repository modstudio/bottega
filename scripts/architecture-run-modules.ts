export const runModuleSpecs = [
  {
    file: 'orchestrator/src/run/run-command-space.ts',
    allowed: [
      '../../../shared/command-space.ts',
      '../database/db.ts',
      '../record/local-row-command-space.ts',
      './run-identifier.ts',
      'bun:sqlite',
    ],
  },
  {
    file: 'orchestrator/src/run/run-preflight.ts',
    allowed: [
      '../dispatch/dispatch-preflight.ts',
      '../review/review-target.ts',
      './run-options.ts',
    ],
  },
  {
    file: 'orchestrator/src/sandbox/checkout-cli-freshness.ts',
    allowed: [
      'node:fs',
      'node:path',
      '../../../shared/install-root.ts',
      '../../../shared/runtime-assets-in-sandbox.ts',
      '../../../shared/state-directory.ts',
    ],
  },
  {
    file: 'orchestrator/src/evidence/pending-score-sql.ts',
    allowed: ['../failure/failure.ts', '../run/run-status.ts'],
  },
  {
    file: 'orchestrator/src/run/cursorless-run-evidence.ts',
    allowed: ['bun:sqlite', '../jobs/jobs.ts'],
  },
  {
    file: 'orchestrator/src/jobs/delegation.ts',
    allowed: [
      '../../../shared/brand.ts',
      '../../../shared/delegation-mode.ts',
      '../../../shared/refusal.ts',
      './jobs.ts',
    ],
  },
  {
    file: 'orchestrator/src/health/delegation-doctor.ts',
    allowed: ['../../../shared/delegation-mode.ts', '../jobs/delegation.ts', '../jobs/jobs.ts'],
  },
  {
    file: 'orchestrator/src/health/launch-agent-doctor.ts',
    allowed: [
      'node:fs',
      'node:fs/promises',
      'node:os',
      'node:path',
      '../../../shared/brand.ts',
      '../../../shared/hosted-url.ts',
      '../../../shared/install-root.ts',
      '../../../shared/launch-agent-liveness.ts',
      '../../../shared/launchd-owners.ts',
      '../../../shared/launch-agent-render.ts',
      '../../../shared/launch-agent-skip.ts',
      '../../../shared/machine-config.ts',
      '../../../shared/runtime-assets.ts',
      '../../../shared/schedule-policy.ts',
      '../../../shared/state-directory.ts',
      '../spare/spare-decisions.ts',
      '../setup/launchd-owners.ts',
      '../../../shared/bounded-process.ts',
    ],
  },
  {
    file: 'orchestrator/src/run/run-subscription-cost.ts',
    allowed: ['../agent/agents.ts'],
  },
  {
    file: 'orchestrator/src/run/run-subscription-cost-store.ts',
    allowed: ['bun:sqlite', '../database/db.ts', './run-subscription-cost.ts'],
  },
  {
    file: 'orchestrator/src/run/run-subscription-prices.ts',
    allowed: [
      '../../../shared/config-client.ts',
      '../config/machine-settings.ts',
      './run-subscription-cost.ts',
      './run-subscription-cost-store.ts',
    ],
  },
  {
    file: 'orchestrator/src/run/run-usage-columns.ts',
    allowed: ['../transport/quota-readings.ts', '../transport/vendor-usage.ts'],
  },
  {
    file: 'orchestrator/src/run/run-mcp-mode.ts',
    allowed: [],
  },
  {
    file: 'orchestrator/src/run/run-tree.ts',
    allowed: [],
  },
  {
    file: 'orchestrator/src/run/run-mcp-launch-scope.ts',
    allowed: [
      '../../../shared/brand.ts',
      '../../../shared/mcp-server-resolver.ts',
      '../agent/agents.ts',
      '../mcp/mcp-credential-literal.ts',
      '../mcp/mcp-probe.ts',
      '../mcp/mcp-server-runtime.ts',
      '../project/projects.ts',
      '../sandbox/codex-mcp-scope.ts',
      '../sandbox/project-mcp-scope.ts',
      '../sandbox/mcp-reader-scope.ts',
      './run-mcp-mode.ts',
      './run-worker-home.ts',
    ],
  },
  {
    file: 'orchestrator/src/run/run-mcp-relay-launch.ts',
    allowed: [
      '../mcp/mcp-relay.ts',
      '../sandbox/codex-mcp-scope.ts',
      '../sandbox/mcp-reader-scope.ts',
      '../sandbox/project-mcp-scope.ts',
      '../sandbox/sandbox.ts',
      './run-mcp-launch-scope.ts',
    ],
  },
  {
    file: 'orchestrator/src/run/startup-loopback.ts',
    allowed: [],
  },
  {
    file: 'orchestrator/src/run/stopped-worktree-decision.ts',
    allowed: [],
  },
  {
    file: 'orchestrator/src/run/stop-close-out-decision.ts',
    allowed: [],
  },
  {
    file: 'orchestrator/src/run/run-number.ts',
    allowed: ['bun:sqlite', '../database/entity-number.ts'],
  },
  {
    file: 'orchestrator/src/run/run-identifier-grammar.ts',
    allowed: [
      '../../../shared/record-id.ts',
      '../../../shared/reference.ts',
      '../record/machine-name.ts',
    ],
  },
  {
    file: 'orchestrator/src/run/run-identifier-names.ts',
    allowed: [
      '../../../shared/machine-config.ts',
      '../record/machine-name.ts',
      './run-identifier-grammar.ts',
    ],
  },
  {
    file: 'orchestrator/src/evidence/premature-final.ts',
    allowed: [],
  },
  {
    file: 'orchestrator/src/route/evidence-model.ts',
    allowed: ['../agent/openrouter.ts'],
  },
  {
    file: 'orchestrator/src/route/prompt-size-bucket.ts',
    allowed: [],
  },
  {
    file: 'orchestrator/src/route/prompt-size-bucket-store.ts',
    allowed: ['../database/db.ts', './prompt-size-bucket.ts', './routing-pool-evidence.ts'],
  },
  {
    file: 'orchestrator/src/route/routing-pool-evidence.ts',
    allowed: [
      '../failure/failure.ts',
      './evidence-model.ts',
      './prompt-size-bucket.ts',
      './route-selection.ts',
    ],
  },
  {
    file: 'orchestrator/src/route/route-candidate-evidence.ts',
    allowed: [
      '../database/db.ts',
      '../failure/failure.ts',
      './prompt-size-bucket.ts',
      './route-selection.ts',
      './routing-pool-evidence.ts',
    ],
  },
  {
    file: 'orchestrator/src/route/subscription-pacing.ts',
    allowed: ['../transport/quota-readings.ts'],
  },
  {
    file: 'orchestrator/src/route/subscription-pacing-store.ts',
    allowed: [
      'bun:sqlite',
      '../run/run-subscription-cost.ts',
      '../run/run-subscription-cost-store.ts',
      './subscription-pacing.ts',
    ],
  },
  {
    file: 'orchestrator/src/route/subscription-pacing-adapter.ts',
    allowed: [
      'bun:sqlite',
      'node:os',
      'node:path',
      '../../../shared/brand.ts',
      '../agent/agents.ts',
      '../transport/codex-account.ts',
      '../transport/codex-quota.ts',
      './subscription-pacing.ts',
      './subscription-pacing-store.ts',
    ],
  },
  {
    file: 'orchestrator/src/route/route-policy.ts',
    allowed: [],
  },
  {
    file: 'orchestrator/src/route/route-second-only.ts',
    allowed: ['../../../shared/brand.ts', './route-candidate.ts'],
  },
  {
    file: 'orchestrator/src/route/route-required-mcp-facts.ts',
    allowed: [
      '../mcp/mcp-compatibility.ts',
      '../mcp/mcp-compatibility-record.ts',
      '../mcp/mcp-probe.ts',
      '../project/projects.ts',
    ],
  },
  {
    file: 'orchestrator/src/route/route-selection.ts',
    allowed: ['../score/score.ts', './route-cost-policy.ts', './route-policy.ts'],
  },
  {
    file: 'orchestrator/src/route/route-metered-policy.ts',
    allowed: [],
  },
  {
    file: 'orchestrator/src/route/route-metered-policy-adapter.ts',
    allowed: ['../agent/agents.ts', '../jobs/jobs.ts', './route-metered-policy.ts'],
  },
  {
    file: 'orchestrator/src/route/route-cost-policy.ts',
    allowed: ['./route-policy.ts'],
  },
  {
    file: 'orchestrator/src/route/route-cost-policy-adapter.ts',
    allowed: ['../../../shared/machine-config.ts', './route-cost-policy.ts'],
  },
  {
    file: 'orchestrator/src/route/route-cost-backtest.ts',
    allowed: [
      '../state/statistics.ts',
      './prompt-size-bucket.ts',
      './route-cost-policy.ts',
      './route-selection.ts',
    ],
  },
  {
    file: 'orchestrator/src/route/route-cost-backtest-adapter.ts',
    allowed: [
      '../agent/agent-registry.ts',
      '../database/db.ts',
      '../jobs/job-fidelity.ts',
      '../jobs/jobs.ts',
      '../review/review-tier-classifier.ts',
      '../run/run-subscription-cost.ts',
      '../state/statistics.ts',
      './prompt-size-bucket.ts',
      './route.ts',
      './route-cost.ts',
      './route-cost-backtest.ts',
      './route-cost-policy.ts',
      './route-selection.ts',
      './route-statistics.ts',
      './routing-backtest.ts',
    ],
  },
  {
    file: 'orchestrator/src/route/route-statistics.ts',
    allowed: ['../state/statistics.ts', './evidence-model.ts'],
  },
  {
    file: 'orchestrator/src/route/routing-evidence-query.ts',
    allowed: [
      '../database/db.ts',
      '../failure/failure.ts',
      './evidence-model.ts',
      './prompt-size-bucket.ts',
      './route-selection.ts',
      './routing-pool-evidence.ts',
    ],
  },
  {
    file: 'orchestrator/src/route/route-cost.ts',
    allowed: [
      '../agent/agent-registry.ts',
      '../database/db.ts',
      '../jobs/job-fidelity.ts',
      '../run/run-subscription-cost.ts',
      '../run/run-subscription-cost-store.ts',
      './prompt-size-bucket.ts',
      './route-statistics.ts',
    ],
  },
  {
    file: 'orchestrator/src/route/routing-refusal.ts',
    allowed: ['../../../shared/refusal.ts', '../refusal-error.ts'],
  },
  {
    file: 'orchestrator/src/route/harness-delegation.ts',
    allowed: [
      '../../../shared/machine-config.ts',
      '../jobs/delegation.ts',
      '../jobs/jobs.ts',
      './routing-refusal.ts',
    ],
  },
  {
    file: 'orchestrator/src/route/running-runs.ts',
    allowed: [
      '../run/synthetic-lifecycle-job.ts',
      'bun:sqlite',
      '../agent/worker-launch-env.ts',
      '../database/db.ts',
    ],
  },
  {
    file: 'orchestrator/src/run/run-bootstrap.ts',
    allowed: ['./run-alive.ts'],
  },
  {
    file: 'orchestrator/src/run/run-coordinator-log.ts',
    allowed: [
      'node:fs',
      'node:path',
      '../filesystem-identity-plan.ts',
      '../route/routing-refusal.ts',
      '../../../shared/secret-shaped.ts',
      './run-artifacts.ts',
    ],
  },
  {
    file: 'orchestrator/src/run/run-terminal-premature.ts',
    allowed: ['../contract/contract.ts', '../evidence/premature-final.ts', '../outcome.ts'],
  },
] as const

export const runModuleBoundarySpecs = [
  {
    name: 'run-coordinator-log-boundary',
    file: 'orchestrator/src/run/run-coordinator-log.ts',
    allowed: [
      'node:fs',
      'node:path',
      '../filesystem-identity-plan.ts',
      '../route/routing-refusal.ts',
      '../../../shared/secret-shaped.ts',
      './run-artifacts.ts',
    ],
    typeOnlyAllowed: [],
    reason: 'Keep coordinator diagnostics independent of run lifecycle policy and database state.',
  },
  {
    name: 'run-diff-boundary',
    file: 'orchestrator/src/run/run-diff.ts',
    allowed: [
      '../../../shared/brand.ts',
      '../../../shared/bounded-process.ts',
      '../../../shared/git-path-list.ts',
      'node:fs',
      '../database/db.ts',
      '../git/git-environment.ts',
      '../lineage/lineage-git.ts',
      '../project/projects.ts',
      '../review/review-read-remedy.ts',
    ],
    typeOnlyAllowed: ['../synchronous-result.ts'],
    reason:
      'Keep run diff independent of run control, transports, routing, the CLI, and worktrees by value.',
  },
] as const
