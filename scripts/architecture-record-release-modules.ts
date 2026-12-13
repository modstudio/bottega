// concern: architecture-manifest
import type { ArchitectureModule } from './architecture.ts'

/** Hosted release record client modules. */
export const recordReleaseModules: ArchitectureModule[] = [
  {
    file: 'orchestrator/src/record/record-api-client-releases.ts',
    allowed: ['zod', 'orchestrator/src/record/record-api-client.ts'],
  },
  {
    file: 'orchestrator/src/record/record-release-check.ts',
    allowed: [
      'shared/brand.ts',
      'orchestrator/src/postgres/postgres-migrate.ts',
      'orchestrator/src/record/record-release-decision.ts',
    ],
  },
  { file: 'orchestrator/src/record/record-release-decision.ts', allowed: [] },
]
