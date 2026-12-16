import type { ArchitectureModule } from './architecture.ts'

export const lifecycleModules: ArchitectureModule[] = [
  {
    file: 'orchestrator/src/lifecycle/tree-identity.ts',
    allowed: ['node:path', 'shared/brand.ts', 'shared/lifecycle-contract.ts'],
  },
  {
    file: 'orchestrator/src/lifecycle/change-tree-base.ts',
    allowed: ['shared/bounded-process.ts', 'orchestrator/src/git/git-environment.ts'],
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
      'orchestrator/src/lifecycle/lifecycle-service.ts',
      'orchestrator/src/project/projects.ts',
      'orchestrator/src/record/record-api-client.ts',
      'orchestrator/src/record/record-lifecycle.ts',
      'orchestrator/src/commands/support.ts',
    ],
  },
]
