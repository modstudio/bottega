import type { ArchitectureModule } from './architecture.ts'

export const lifecycleModules: ArchitectureModule[] = [
  {
    file: 'orchestrator/src/close/close-out-change-tree.ts',
    allowed: ['orchestrator/src/database/db.ts', 'orchestrator/src/close/close-out-report.ts'],
  },
  {
    file: 'orchestrator/src/close/close-out-options.ts',
    allowed: [
      'orchestrator/src/close/close-out-change-tree.ts',
      'orchestrator/src/close/close-out-preparation.ts',
      'orchestrator/src/close/tree-keep-decision.ts',
    ],
  },
  {
    file: 'orchestrator/src/session/session-change-tree-release.ts',
    allowed: [
      'orchestrator/src/close/close-out.ts',
      'orchestrator/src/lifecycle/reconciler-adapter.ts',
    ],
  },
  {
    file: 'orchestrator/src/run/run-change-tree-release.ts',
    allowed: [
      'orchestrator/src/close/close-out.ts',
      'orchestrator/src/lifecycle/reconciler-adapter.ts',
      'orchestrator/src/worktree/worktree-types.ts',
    ],
  },
  {
    file: 'orchestrator/src/lifecycle/tree-identity.ts',
    allowed: ['node:path', 'shared/brand.ts', 'shared/lifecycle-contract.ts'],
  },
  {
    file: 'orchestrator/src/lifecycle/change-tree-base.ts',
    allowed: ['shared/bounded-process.ts', 'orchestrator/src/git/git-environment.ts'],
  },
  {
    file: 'orchestrator/src/lifecycle/may-release.ts',
    allowed: [
      'shared/brand.ts',
      'shared/lifecycle-contract.ts',
      'orchestrator/src/lifecycle/tree-identity.ts',
    ],
  },
  {
    file: 'orchestrator/src/lifecycle/change-tree-teardown.ts',
    allowed: ['orchestrator/src/lifecycle/may-release.ts'],
  },
  {
    file: 'orchestrator/src/lifecycle/change-tree-reclaim.ts',
    allowed: ['orchestrator/src/lifecycle/reconciler-adapter.ts'],
  },
  {
    file: 'orchestrator/src/lifecycle/reconciler.ts',
    allowed: [
      'shared/lifecycle-contract.ts',
      'orchestrator/src/lifecycle/change-tree-teardown.ts',
      'orchestrator/src/lifecycle/may-release.ts',
    ],
  },
  {
    file: 'orchestrator/src/lifecycle/reconciler-adapter.ts',
    allowed: [
      'node:fs',
      'node:path',
      'shared/brand.ts',
      'shared/lifecycle-contract.ts',
      'orchestrator/src/branch/branch-disposal.ts',
      'orchestrator/src/database/db.ts',
      'orchestrator/src/git/git-environment.ts',
      'orchestrator/src/lineage/lineage-git.ts',
      'orchestrator/src/project/project-read.ts',
      'orchestrator/src/record/machine-identity.ts',
      'orchestrator/src/record/record-api-client.ts',
      'orchestrator/src/record/record-project-destination-client.ts',
      'orchestrator/src/resources/process-inventory.ts',
      'orchestrator/src/resources/session-process-anchoring.ts',
      'orchestrator/src/run/run-lease.ts',
      'orchestrator/src/worktree/worktree-create.ts',
      'orchestrator/src/worktree/worktree-remove.ts',
      'orchestrator/src/worktree/worktree-types.ts',
      'orchestrator/src/lifecycle/change-tree-teardown.ts',
      'orchestrator/src/lifecycle/lifecycle-service.ts',
      'orchestrator/src/lifecycle/may-release.ts',
      'orchestrator/src/lifecycle/reconciler.ts',
      'orchestrator/src/lifecycle/tree-identity.ts',
    ],
  },
  {
    file: 'orchestrator/src/lifecycle/change-tree-create.ts',
    allowed: [
      'shared/brand.ts',
      'shared/lifecycle-contract.ts',
      'orchestrator/src/lifecycle/lifecycle-next.ts',
      'orchestrator/src/lifecycle/tree-identity.ts',
    ],
  },
  {
    file: 'orchestrator/src/lifecycle/change-tree-ports.ts',
    allowed: [
      'shared/lifecycle-contract.ts',
      'orchestrator/src/database/db.ts',
      'orchestrator/src/git/git-environment.ts',
      'orchestrator/src/lifecycle/change-tree-create.ts',
      'orchestrator/src/lifecycle/lifecycle-service.ts',
      'orchestrator/src/lifecycle/tree-identity.ts',
      'orchestrator/src/project/project-lock.ts',
      'orchestrator/src/project/projects.ts',
      'orchestrator/src/worktree/worktree-create.ts',
      'orchestrator/src/worktree/worktree-types.ts',
    ],
  },
  {
    file: 'orchestrator/src/lifecycle/lifecycle-next.ts',
    allowed: [
      'shared/lifecycle-contract.ts',
      'shared/lifecycle-stages.ts',
      'orchestrator/src/record/record-lifecycle.ts',
    ],
  },
  {
    file: 'orchestrator/src/lifecycle/lifecycle-service.ts',
    allowed: [
      'shared/lifecycle-contract.ts',
      'orchestrator/src/record/record-api-client-lifecycle.ts',
      'orchestrator/src/record/record-lifecycle.ts',
      'orchestrator/src/lifecycle/lifecycle-next.ts',
    ],
  },
  {
    file: 'orchestrator/src/commands/change.ts',
    allowed: [
      'commander',
      'shared/brand.ts',
      'shared/lifecycle-stages.ts',
      'orchestrator/src/config-store/runtime.ts',
      'orchestrator/src/lifecycle/reconciler-adapter.ts',
      'orchestrator/src/lifecycle/lifecycle-service.ts',
      'orchestrator/src/project/projects.ts',
      'orchestrator/src/record/record-api-client.ts',
      'orchestrator/src/record/record-lifecycle.ts',
      'orchestrator/src/commands/support.ts',
    ],
  },
]
