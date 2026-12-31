import type { ArchitectureModule } from './architecture.ts'

export const recordLifecycleModules: ArchitectureModule[] = [
  {
    file: 'orchestrator/src/record/record-lifecycle-input.ts',
    allowed: [
      'zod',
      'shared/lifecycle-contract.ts',
      'shared/lifecycle-stages.ts',
      'shared/record-paging-contract.ts',
      'orchestrator/src/record/record-lifecycle.ts',
    ],
  },
  {
    file: 'orchestrator/src/record/record-lifecycle-refusal.ts',
    allowed: [
      'shared/brand.ts',
      'shared/lifecycle-contract.ts',
      'orchestrator/src/record/record-lifecycle.ts',
    ],
  },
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
      'orchestrator/src/record/record-lifecycle-rows.ts',
      'orchestrator/src/record/record-pool.ts',
      'orchestrator/src/record/record-sequence.ts',
    ],
  },
  {
    file: 'orchestrator/src/record/record-api-lifecycle-routes.ts',
    allowed: [
      'hono',
      'shared/lifecycle-contract.ts',
      'orchestrator/src/record/record-auth.ts',
      'orchestrator/src/record/record-cursor.ts',
      'orchestrator/src/record/record-lifecycle.ts',
      'orchestrator/src/record/record-lifecycle-input.ts',
      'orchestrator/src/record/record-lifecycle-refusal.ts',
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
      'orchestrator/src/record/record-lifecycle-refusal.ts',
    ],
  },
  {
    file: 'orchestrator/src/record/record-api-lifecycle.fixture.ts',
    allowed: ['orchestrator/src/record/record-api-client.ts'],
  },
  {
    file: 'orchestrator/src/record/record-lifecycle-local.ts',
    allowed: [
      'bun:sqlite',
      'shared/lifecycle-stages.ts',
      'shared/record-id.ts',
      'shared/record-paging-contract.ts',
      'orchestrator/src/database/db.ts',
      'orchestrator/src/database/lifecycle-number.ts',
      'orchestrator/src/record/record-lifecycle-local-children.ts',
      'orchestrator/src/record/record-lifecycle-local-support.ts',
      'orchestrator/src/record/record-api-client-lifecycle.ts',
      'orchestrator/src/record/record-cursor.ts',
      'orchestrator/src/record/record-lifecycle.ts',
      'orchestrator/src/record/record-lifecycle-rows.ts',
      'shared/record-timestamp.ts',
      'orchestrator/src/record/record-lifecycle-input.ts',
      'orchestrator/src/record/record-lifecycle-refusal.ts',
    ],
  },
  {
    file: 'orchestrator/src/record/record-lifecycle-local-children.ts',
    allowed: [
      'bun:sqlite',
      'shared/lifecycle-contract.ts',
      'shared/lifecycle-stages.ts',
      'shared/record-id.ts',
      'orchestrator/src/record/record-lifecycle-local-support.ts',
      'orchestrator/src/record/record-api-client-lifecycle.ts',
      'orchestrator/src/record/record-lifecycle-rows.ts',
      'shared/record-timestamp.ts',
      'orchestrator/src/record/record-lifecycle-input.ts',
      'orchestrator/src/record/record-lifecycle-refusal.ts',
    ],
  },
  {
    file: 'orchestrator/src/record/record-lifecycle-local-support.ts',
    allowed: [
      'bun:sqlite',
      'orchestrator/src/database/db.ts',
      'orchestrator/src/record/record-api-client-error.ts',
      'orchestrator/src/record/record-lifecycle-rows.ts',
      'zod',
      'orchestrator/src/record/record-lifecycle-input.ts',
      'orchestrator/src/record/record-lifecycle-refusal.ts',
    ],
  },
  {
    file: 'orchestrator/src/record/record-lifecycle-rows.ts',
    allowed: [
      'shared/lifecycle-contract.ts',
      'shared/lifecycle-stages.ts',
      'shared/record-timestamp.ts',
    ],
  },
  {
    file: 'orchestrator/src/record/lifecycle-client-selection.ts',
    allowed: [
      'orchestrator/src/record/record-lifecycle-local.ts',
      'orchestrator/src/record/record-api-client.ts',
      'orchestrator/src/record/record-write-authority.ts',
    ],
  },
  {
    file: 'orchestrator/src/record/lifecycle-client-contract.fixture.ts',
    allowed: [
      'bun:test',
      'shared/record-paging-contract.ts',
      'orchestrator/src/record/record-api-client-lifecycle.ts',
      'shared/brand.ts',
    ],
  },
  {
    file: 'orchestrator/src/database/lifecycle-schema.ts',
    allowed: [
      'drizzle-orm',
      'drizzle-orm/sqlite-core',
      'shared/lifecycle-contract.ts',
      'shared/lifecycle-stages.ts',
      'orchestrator/src/database/lifecycle-project-schema.ts',
    ],
  },
  {
    file: 'orchestrator/src/database/lifecycle-number.ts',
    allowed: ['bun:sqlite'],
  },
  {
    file: 'orchestrator/src/database/lifecycle-project-schema.ts',
    allowed: ['drizzle-orm/sqlite-core'],
  },
  {
    file: 'orchestrator/src/record/lifecycle-project-references.ts',
    allowed: [
      'bun:sqlite',
      'orchestrator/src/database/lifecycle-rekey-preflight.ts',
      'orchestrator/src/record/record-write-authority.ts',
      'orchestrator/src/record/record-lifecycle-local-project.ts',
    ],
  },
  {
    file: 'orchestrator/src/record/record-lifecycle-local-project.ts',
    allowed: ['bun:sqlite'],
  },
  {
    file: 'orchestrator/src/database/lifecycle-rekey-preflight.ts',
    allowed: ['bun:sqlite', 'orchestrator/src/database/db.ts'],
  },
]
