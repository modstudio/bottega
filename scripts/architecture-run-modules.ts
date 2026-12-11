export const runModuleSpecs = [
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
    file: 'orchestrator/src/run/run-mcp-launch-scope.ts',
    allowed: [
      '../agent/agents.ts',
      '../mcp/mcp-credential-literal.ts',
      '../mcp/mcp-probe.ts',
      '../project/projects.ts',
      '../sandbox/codex-mcp-scope.ts',
      '../sandbox/project-mcp-scope.ts',
      './run-mcp-mode.ts',
      './run-worker-home.ts',
    ],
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

