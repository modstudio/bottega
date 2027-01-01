import type { ImportBoundary } from './architecture-boundaries.ts'
import { canonLoadBoundarySpecs } from './architecture-canon-load-boundaries.ts'

const source = 'orchestrator/src/canon/'

const canonFilesBoundarySpecs: ImportBoundary[] = [
  {
    name: 'canon-files-boundary',
    file: `${source}canon-files.ts`,
    allowed: [
      'node:fs',
      'node:path',
      'shared/git.ts',
      'shared/git-path-list.ts',
      'shared/bounded-process.ts',
      `${source}canon-lint.ts`,
      `${source}codex-project-doc.ts`,
    ],
    typeOnlyAllowed: [],
    reason:
      'Keep canon file collection independent of stores, commands, runs, routing, transports, and worktrees.',
  },
  {
    name: 'canon-pack-content-boundary',
    file: `${source}pack-content.ts`,
    allowed: ['shared/canon-frontmatter.ts', `${source}canon-hydrate.ts`, `${source}canon-lint.ts`],
    typeOnlyAllowed: [],
    reason: 'Keep pack composition a pure decision over supplied canon content.',
  },
]

const canonEditGuardBoundarySpecs: ImportBoundary[] = [
  {
    name: 'canon-edit-bash-boundary',
    file: `${source}canon-edit-bash.ts`,
    allowed: ['node:path'],
    typeOnlyAllowed: [],
    reason: 'Keep Bash tokenisation and write-target extraction pure.',
  },
  {
    name: 'canon-edit-transcript-boundary',
    file: `${source}canon-edit-transcript.ts`,
    allowed: [],
    typeOnlyAllowed: [],
    reason: 'Keep transcript role, pairing, and watermark-window parsing pure.',
  },
  {
    name: 'canon-edit-guard-boundary',
    file: `${source}canon-edit-guard.ts`,
    allowed: ['node:path', `${source}canon-edit-bash.ts`],
    typeOnlyAllowed: [`${source}canon-edit-transcript.ts`],
    reason:
      'Keep the pre-edit canon decision pure and independent of filesystems, stores, commands, and processes.',
  },
  {
    name: 'canon-edit-hook-handler-boundary',
    file: `${source}canon-edit-hook-handler.ts`,
    allowed: [
      'node:path',
      `${source}canon-edit-bash.ts`,
      `${source}canon-edit-guard.ts`,
      `${source}canon-edit-transcript.ts`,
    ],
    typeOnlyAllowed: [],
    reason: 'Keep hook sequencing in-process and independent of concrete I/O adapters.',
  },
  {
    name: 'canon-edit-hook-ports-boundary',
    file: `${source}canon-edit-hook-ports.ts`,
    allowed: [
      'node:fs',
      'node:path',
      'shared/canon-frontmatter.ts',
      'shared/state-directory.ts',
      'orchestrator/src/database/db.ts',
      'orchestrator/src/project/projects.ts',
    ],
    typeOnlyAllowed: [
      `${source}canon-edit-hook-handler.ts`,
      `${source}canon-edit-guard.ts`,
      `${source}canon-edit-transcript.ts`,
    ],
    reason: 'Keep concrete hook facts limited to canon files, state, and the project register.',
  },
  {
    name: 'canon-edit-guard-hook-boundary',
    file: 'orchestrator/hooks/canon-edit-guard.ts',
    allowed: [
      `${source}canon-edit-hook-handler.ts`,
      `${source}canon-edit-hook-ports.ts`,
      `${source}canon-edit-guard.ts`,
    ],
    typeOnlyAllowed: [],
    reason:
      'Keep the hook as the thin adapter from harness, tree, register, and state facts to the pure canon decision.',
  },
]

const canonEmptyStoreRefusalBoundarySpecs: ImportBoundary[] = [
  {
    name: 'canon-refusals-boundary',
    file: `${source}canon-refusals.ts`,
    allowed: [
      'shared/brand.ts',
      'shared/refusal.ts',
      'orchestrator/src/refusal-error.ts',
      `${source}canon-empty-store-refusal.ts`,
    ],
    typeOnlyAllowed: [],
    reason: 'Keep canon refusal wording independent of canon planning, stores, trees and commands.',
  },
  {
    name: 'user-canon-home-refusals-boundary',
    file: `${source}user-canon-home-refusals.ts`,
    allowed: ['shared/brand.ts', 'shared/refusal.ts', 'orchestrator/src/refusal-error.ts'],
    typeOnlyAllowed: [],
    reason: 'Keep user canon home refusal wording independent of filesystems, stores and commands.',
  },
  {
    name: 'canon-empty-store-refusal-boundary',
    file: `${source}canon-empty-store-refusal.ts`,
    allowed: ['shared/brand.ts'],
    typeOnlyAllowed: [],
    reason:
      'Keep the empty-project canon store refusal text independent of planning, stores, and commands.',
  },
]

const canonCommandBoundarySpecs: ImportBoundary[] = [
  {
    name: 'canon-commands-boundary',
    file: `${source}canon-commands.ts`,
    allowed: [
      'shared/brand.ts',
      'node:fs',
      'node:path',
      'zod',
      `${source}canon.ts`,
      `${source}canon-apply.ts`,
      `${source}canon-audit.ts`,
      `${source}canon-command-space.ts`,
      `${source}canon-empty-store-refusal.ts`,
      `${source}canon-files.ts`,
      `${source}canon-hydrate.ts`,
      `${source}canon-import-policy.ts`,
      `${source}canon-lint.ts`,
      `${source}canon-refusals.ts`,
      `${source}canon-write-gate.ts`,
      `${source}canon-load-files.ts`,
      `${source}canon-load.ts`,
      `${source}canon-stored-rows.ts`,
      `${source}canon-mirror.ts`,
      `${source}user-canon-commands.ts`,
      'orchestrator/src/agent/worker-launch-env.ts',
      'orchestrator/src/agent/agent-registry.ts',
      'orchestrator/src/setup/setup-in-use-harnesses-runtime.ts',
      'orchestrator/src/doc/docs.ts',
      'orchestrator/src/doc/doc-authoritative-read.ts',
      'orchestrator/src/doc/doc-read-store.ts',
      'orchestrator/src/doc/canon-import-collision.ts',
      'orchestrator/src/doc/doc-write-allowed.ts',
      'orchestrator/src/doc/canon-import.ts',
      `${source}evals.ts`,
      'orchestrator/src/project/projects.ts',
      'orchestrator/src/workflow/workflow-tree-store.ts',
      'shared/ratchet.ts',
    ],
    typeOnlyAllowed: [],
    reason:
      'Keep canon command adapters independent of runs, routing, transports, the CLI, and worktrees.',
  },
]

export const canonMirrorDecisionBoundarySpecs: ImportBoundary[] = [
  {
    name: 'canon-mirror-hooks-boundary',
    file: `${source}canon-mirror-hooks.ts`,
    allowed: ['shared/brand.ts', 'shared/attribution-markers.ts'],
    typeOnlyAllowed: [],
    reason: 'Keep the hook-free git form and its message rule independent of publication.',
  },
  {
    name: 'canon-mirror-pull-request-boundary',
    file: `${source}canon-mirror-pull-request.ts`,
    allowed: [
      'shared/git.ts',
      'orchestrator/src/pull-request/merge-queue-forge.ts',
      'orchestrator/src/pull-request/pr-admission.ts',
      'orchestrator/src/pull-request/pull-request-checks.ts',
      `${source}canon-mirror-hooks.ts`,
      `${source}canon-mirror-merge-decision.ts`,
    ],
    typeOnlyAllowed: ['orchestrator/src/config/github-token.ts', `${source}canon-mirror-port.ts`],
    reason: 'Keep mirror forge operations independent of canon planning and run state.',
  },
  {
    name: 'canon-exact-copy-boundary',
    file: `${source}canon-exact-copy.ts`,
    allowed: [
      'shared/git.ts',
      'shared/git-path-list.ts',
      'shared/lineage-git.ts',
      'orchestrator/src/database/db.ts',
      'orchestrator/src/run/synthetic-lifecycle-job.ts',
      `${source}canon-files.ts`,
      `${source}canon-hydrate.ts`,
      `${source}canon-stored-rows.ts`,
    ],
    typeOnlyAllowed: ['bun:sqlite', 'orchestrator/src/project/projects.ts'],
    reason:
      'Keep the shared exact-copy decision independent of review admission and forge operations.',
  },
  {
    name: 'canon-mirror-lint-decision-boundary',
    file: `${source}canon-mirror-lint-decision.ts`,
    allowed: [`${source}canon-lint.ts`],
    typeOnlyAllowed: [],
    reason: 'Keep mirror lint refusal rendering separate from publication lifecycle.',
  },
  {
    name: 'canon-mirror-merge-decision-boundary',
    file: `${source}canon-mirror-merge-decision.ts`,
    allowed: ['shared/brand.ts', 'orchestrator/src/pull-request/merge-decision.ts'],
    typeOnlyAllowed: [
      'orchestrator/src/project/projects.ts',
      `${source}canon-exact-copy.ts`,
      `${source}canon-mirror-port.ts`,
    ],
    reason:
      'Keep automatic mirror merge policy and required-check proof independent of concrete forge operations.',
  },
  {
    name: 'canon-mirror-authoritative-snapshot-boundary',
    file: `${source}canon-mirror-authoritative-snapshot.ts`,
    allowed: [
      `${source}canon-mirror-revisions.ts`,
      `${source}canon-stored-rows.ts`,
      'orchestrator/src/refusal-error.ts',
      'orchestrator/src/review-funnel/review-funnel-policy.ts',
      'shared/refusal.ts',
    ],
    typeOnlyAllowed: [],
    reason: 'Keep hosted mirror prefetch outside the synchronous worktree lock.',
  },
  {
    name: 'canon-mirror-failure-boundary',
    file: `${source}canon-mirror-failure.ts`,
    allowed: [],
    typeOnlyAllowed: [],
    reason: 'Keep canon mirror failure composition a pure decision over supplied messages.',
  },
  {
    name: 'canon-mirror-leftover-boundary',
    file: `${source}canon-mirror-leftover.ts`,
    allowed: [],
    typeOnlyAllowed: [],
    reason: 'Keep leftover reclamation policy independent of Git, stores, and lifecycle adapters.',
  },
  {
    name: 'canon-mirror-revert-guard-boundary',
    file: `${source}canon-mirror-revert-guard.ts`,
    allowed: ['shared/brand.ts'],
    typeOnlyAllowed: [],
    reason: 'Keep the silent-revert guard a pure decision over commit and revision facts.',
  },
  {
    name: 'canon-mirror-revisions-boundary',
    file: `${source}canon-mirror-revisions.ts`,
    allowed: [
      'orchestrator/src/database/db.ts',
      'orchestrator/src/doc/doc-authoritative-read.ts',
      `${source}canon-hydrate.ts`,
      `${source}canon-mirror-revert-guard.ts`,
    ],
    typeOnlyAllowed: ['bun:sqlite'],
    reason: 'Keep revision-history reads separate from the mirror publication lifecycle.',
  },
]

const canonMirrorBoundarySpecs: ImportBoundary[] = [
  ...canonMirrorDecisionBoundarySpecs,
  {
    name: 'canon-apply-boundary',
    file: `${source}canon-apply.ts`,
    allowed: ['node:fs', 'node:path', 'orchestrator/src/refusal-error.ts', 'shared/refusal.ts'],
    typeOnlyAllowed: [`${source}canon-hydrate.ts`],
    reason: 'Keep hydration file writes independent of stores, commands, runs, and transports.',
  },
  {
    name: 'canon-mirror-boundary',
    file: `${source}canon-mirror.ts`,
    allowed: [
      'shared/brand.ts',
      'shared/git-path-list.ts',
      'shared/clip-text.ts',
      'shared/commit-shape.ts',
      'node:crypto',
      'node:fs',
      'node:os',
      'node:path',
      'shared/record-id.ts',
      'shared/bounded-process.ts',
      `${source}canon-apply.ts`,
      `${source}canon-exact-copy.ts`,
      'shared/secret-shaped.ts',
      'shared/write-shape.ts',
      `${source}canon-refusals.ts`,
      `${source}canon-files.ts`,
      `${source}canon-hydrate.ts`,
      `${source}canon-lint.ts`,
      `${source}canon-stored-rows.ts`,
      `${source}canon-mirror-failure.ts`,
      `${source}canon-mirror-hooks.ts`,
      `${source}canon-mirror-leftover.ts`,
      `${source}canon-mirror-checkout.ts`,
      `${source}canon-mirror-lint-decision.ts`,
      `${source}canon-mirror-merge-decision.ts`,
      `${source}canon-mirror-revisions.ts`,
      `${source}canon-mirror-authoritative-snapshot.ts`,
      `${source}canon-mirror-pull-request.ts`,
      `${source}canon-mirror-port.ts`,
      'orchestrator/src/close/close-out.ts',
      'orchestrator/src/close/close-out-preparation.ts',
      'orchestrator/src/close/close-out-questions.ts',
      'orchestrator/src/close/close-out-tree-naming.ts',
      'orchestrator/src/database/db.ts',
      'orchestrator/src/config/github-token.ts',
      'orchestrator/src/git/fetch-retry.ts',
      'orchestrator/src/git/git-environment.ts',
      'orchestrator/src/mcp/hub-notes.ts',
      'orchestrator/src/project/project-lock.ts',
      'orchestrator/src/project/projects.ts',
      'orchestrator/src/pull-request/task-cursor-admission.ts',
      'orchestrator/src/resources/resource-claims.ts',
      'orchestrator/src/run/run-lease.ts',
      'orchestrator/src/run/run-number.ts',
      'orchestrator/src/run/synthetic-lifecycle-job.ts',
      'orchestrator/src/workflow/autonomy-scopes.ts',
      'orchestrator/src/workflow/workflow-tree-store.ts',
      'orchestrator/src/system-checkout.ts',
      'orchestrator/src/worktree/worktree-attribution.ts',
    ],
    typeOnlyAllowed: ['bun:sqlite'],
    reason:
      'Keep scheduled canon publication limited to hydration, registered lifecycle, pull-request admission, and its Git/GitHub port.',
  },
]

const canonAuditBoundarySpecs: ImportBoundary[] = [
  {
    name: 'canon-audit-decision-boundary',
    file: `${source}canon-audit-decision.ts`,
    allowed: ['shared/write-shape.ts'],
    typeOnlyAllowed: ['shared/ratchet.ts'],
    reason:
      'Keep canon audit note identity and filing decisions pure and independent of filesystems, stores, commands, and processes.',
  },
  {
    name: 'canon-audit-boundary',
    file: `${source}canon-audit.ts`,
    allowed: [
      `${source}canon-audit-decision.ts`,
      `${source}canon-files.ts`,
      `${source}canon-lint.ts`,
      'orchestrator/src/mcp/hub-notes.ts',
      'orchestrator/src/project/projects.ts',
    ],
    typeOnlyAllowed: ['shared/ratchet.ts'],
    reason:
      'Keep the repository canon audit dependent only on canon facts, the project register, and the published note boundary.',
  },
]

const userCanonBoundarySpecs: ImportBoundary[] = [
  {
    name: 'canon-import-policy-boundary',
    file: `${source}canon-import-policy.ts`,
    allowed: [
      `${source}canon-hydrate.ts`,
      `${source}canon-write-gate.ts`,
      `${source}user-canon-home.ts`,
    ],
    typeOnlyAllowed: [`${source}canon-lint.ts`],
    reason: 'Keep canon import policy pure and independent of stores, transports, and commands.',
  },
  {
    name: 'canon-import-boundary',
    file: 'orchestrator/src/doc/canon-import.ts',
    allowed: [
      'orchestrator/src/database/db.ts',
      'orchestrator/src/record/record-api-client.ts',
      'orchestrator/src/record/record-write-authority.ts',
      'shared/record/schema.ts',
      'orchestrator/src/worker-store-write.ts',
      'orchestrator/src/doc/doc-authoritative-read.ts',
      'orchestrator/src/doc/doc-read-store.ts',
      'orchestrator/src/doc/doc-hosted-client.ts',
      'orchestrator/src/doc/canon-import-collision.ts',
      'orchestrator/src/doc/doc-secret-scan.ts',
      'orchestrator/src/doc/doc-revision-store.ts',
      'orchestrator/src/doc/doc-write-identity.ts',
    ],
    typeOnlyAllowed: [],
    reason:
      'Keep canon batch mirroring independent of commands, filesystems, and unrelated stores.',
  },
  {
    name: 'user-canon-commands-boundary',
    file: `${source}user-canon-commands.ts`,
    allowed: [
      'shared/brand.ts',
      'shared/ratchet.ts',
      'shared/state-directory.ts',
      'orchestrator/src/doc/docs.ts',
      'orchestrator/src/doc/doc-authoritative-read.ts',
      'orchestrator/src/doc/doc-read-store.ts',
      'orchestrator/src/doc/canon-import-collision.ts',
      'orchestrator/src/doc/doc-write-allowed.ts',
      'orchestrator/src/doc/canon-import.ts',
      'orchestrator/src/doc/pack-projects.ts',
      `${source}canon-import-policy.ts`,
      'orchestrator/src/project/projects.ts',
      'orchestrator/src/run/run-process.ts',
      'orchestrator/src/settings/settings-machine-write-authority.ts',
      `${source}canon-refusals.ts`,
      `${source}canon-lint.ts`,
      `${source}canon-write-gate.ts`,
      `${source}user-canon-home.ts`,
      `${source}user-canon-home-files.ts`,
    ],
    typeOnlyAllowed: [],
    reason:
      'Keep user canon commands independent of runs, routing, transports, the CLI, and worktrees.',
  },
  {
    name: 'user-canon-home-boundary',
    file: `${source}user-canon-home.ts`,
    allowed: [
      'node:path',
      'shared/brand.ts',
      'shared/canon-frontmatter.ts',
      'shared/refusal.ts',
      'shared/user-canon-home.ts',
      'orchestrator/src/refusal-error.ts',
      `${source}canon-budget.ts`,
    ],
    typeOnlyAllowed: [],
    reason:
      'Keep user canon home mapping and hydration decisions pure and independent of filesystems, stores, commands, and processes.',
  },
  {
    name: 'user-canon-home-files-boundary',
    file: `${source}user-canon-home-files.ts`,
    allowed: [
      'shared/brand.ts',
      'shared/user-canon-home.ts',
      'node:fs',
      'node:path',
      'orchestrator/src/settings/settings-write.ts',
      `${source}user-canon-home-refusals.ts`,
      `${source}user-canon-home.ts`,
    ],
    typeOnlyAllowed: ['shared/state-directory.ts'],
    reason:
      'Keep user canon home file access independent of stores, commands, runs, routing, and transports.',
  },
]

const canonRemovalBoundarySpecs: ImportBoundary[] = [
  {
    name: 'canon-removal-boundary',
    file: 'orchestrator/src/doc/canon-removal.ts',
    allowed: [
      `${source}canon-files.ts`,
      `${source}canon-hydrate.ts`,
      `${source}canon-write-gate.ts`,
      'orchestrator/src/project/projects.ts',
      'orchestrator/src/workflow/workflow-tree-store.ts',
      'orchestrator/src/doc/doc-read-store.ts',
      'orchestrator/src/doc/doc-write-allowed.ts',
    ],
    typeOnlyAllowed: [],
    reason:
      'Keep canon removal preflight dependent on canon decisions and the services that gather its repository and workflow facts.',
  },
]

export const canonBoundarySpecs = [
  ...canonFilesBoundarySpecs,
  ...canonEditGuardBoundarySpecs,
  ...canonAuditBoundarySpecs,
  ...canonEmptyStoreRefusalBoundarySpecs,
  ...canonCommandBoundarySpecs,
  ...canonMirrorBoundarySpecs,
  ...canonRemovalBoundarySpecs,
  ...userCanonBoundarySpecs,
  ...canonLoadBoundarySpecs,
]
