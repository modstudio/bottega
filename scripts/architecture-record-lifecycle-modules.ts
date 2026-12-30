import type { ArchitectureModule } from './architecture.ts'

export const recordLifecycleModules: ArchitectureModule[] = [
  {
    file: 'orchestrator/src/record/record-lifecycle.ts',
    allowed: [
      'bun',
      'shared/lifecycle-contract.ts',
      'shared/lifecycle-stages.ts',
      'shared/record/jsonb-sql.ts',
      'shared/record/schema.ts',
      'shared/record/tenant.ts',
      'shared/record-timestamp.ts',
      'orchestrator/src/record/record-pool.ts',
      'orchestrator/src/record/record-sequence.ts',
    ],
  },
  {
    file: 'orchestrator/src/record/record-api-lifecycle-routes.ts',
    allowed: [
      'hono',
      'zod',
      'shared/brand.ts',
      'shared/lifecycle-contract.ts',
      'shared/lifecycle-stages.ts',
      'shared/record-paging-contract.ts',
      'orchestrator/src/record/record-auth.ts',
      'orchestrator/src/record/record-cursor.ts',
      'orchestrator/src/record/record-lifecycle.ts',
    ],
  },
  {
    file: 'orchestrator/src/record/record-api-client-lifecycle.ts',
    allowed: [
      'shared/lifecycle-contract.ts',
      'shared/record-paging-contract.ts',
      'orchestrator/src/record/record-lifecycle.ts',
      'orchestrator/src/record/record-api-client-paths.ts',
      'orchestrator/src/record/record-api-client-response.ts',
    ],
  },
  {
    file: 'orchestrator/src/record/record-api-lifecycle.fixture.ts',
    allowed: ['orchestrator/src/record/record-api-client.ts'],
  },
]
