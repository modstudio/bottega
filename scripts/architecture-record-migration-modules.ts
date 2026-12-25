import { dirname, normalize } from 'node:path'
import type { ArchitectureModule } from './architecture.ts'

const module = (file: string, allowed: string[]): ArchitectureModule => ({
  file,
  allowed: allowed.map((target) =>
    target.startsWith('.') ? normalize(`${dirname(file)}/${target}`) : target,
  ),
})

export const recordMigrationModules = [
  module('orchestrator/src/postgres/migration-failure.ts', []),
  module('orchestrator/src/postgres/migration-notices.ts', []),
  module('orchestrator/src/postgres/postgres-machine-api-key-rls.fixture.ts', [
    'bun:test',
    '../../../shared/bounded-fetch.ts',
    '../../../shared/record/schema.ts',
    '../../../shared/record-call-trace.ts',
    '../../../shared/record-request-headers.ts',
    '../../test/fixtures/postgres-rls.ts',
    '../record/record-auth.ts',
    '../record/record-machine-credentials.ts',
  ]),
  module('orchestrator/src/postgres/postgres-migrate.ts', [
    '../../../shared/install-root.ts',
    '../../../shared/record/migration-session.ts',
  ]),
  module('orchestrator/src/record/record-migrate-service.ts', [
    '../../../shared/machine-config.ts',
    '../connection-password-redaction.ts',
    '../postgres/postgres-migrate.ts',
    './record-space-built-ins.ts',
    './record-tunnel-error.ts',
  ]),
]
