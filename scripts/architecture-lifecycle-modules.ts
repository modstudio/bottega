import type { ArchitectureModule } from './architecture.ts'

export const lifecycleModules: ArchitectureModule[] = [
  {
    file: 'orchestrator/src/lifecycle/lifecycle-next.ts',
    allowed: ['shared/lifecycle-stages.ts', 'orchestrator/src/record/record-lifecycle.ts'],
  },
  {
    file: 'orchestrator/src/lifecycle/lifecycle-service.ts',
    allowed: [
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
