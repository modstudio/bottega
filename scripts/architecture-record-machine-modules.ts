import { dirname, normalize } from 'node:path'
import type { ArchitectureModule } from './architecture.ts'

const module = (file: string, allowed: string[]): ArchitectureModule => ({
  file,
  allowed: allowed.map((target) =>
    target.startsWith('.') ? normalize(`${dirname(file)}/${target}`) : target,
  ),
})

export const recordMachineModules: ArchitectureModule[] = [
  module('orchestrator/src/record/record-api-client-machine.ts', [
    './record-api-client-paths.ts',
    './machine-name-resolution.ts',
  ]),
  module('orchestrator/src/record/record-api-machine.ts', [
    'hono',
    'hono/timeout',
    'zod',
    './record-auth.ts',
    './machine-name-resolution.ts',
  ]),
  module('orchestrator/src/record/machine-name-resolution.ts', [
    'zod',
    '../../../shared/brand.ts',
    './machine-name.ts',
  ]),
  module('orchestrator/src/record/machine-name.ts', [
    '../../../shared/brand.ts',
    '../../../shared/machine-config.ts',
    '../../../shared/machine-label.ts',
  ]),
  module('orchestrator/src/record/machine-name-record.ts', [
    'bun',
    './machine-name-resolution.ts',
    '../../../shared/record-id.ts',
    '../../../shared/record-space-membership.ts',
    '../../../shared/record-space-request.ts',
    './record-auth.ts',
    './machine-name.ts',
    './record-sync-contract.ts',
    './record-sync-decision.ts',
    './record-sync-principal.ts',
    './record-pool.ts',
  ]),
  module('orchestrator/src/record/machine-name-command.ts', [
    '../../../shared/brand.ts',
    '../../../shared/machine-config.ts',
    '../../../shared/machine-label.ts',
    './machine-identity.ts',
    './machine-name.ts',
    './record-api-client.ts',
    './record-sync.ts',
    '../ssh/ssh-publish-refresh.ts',
    '../machine-sleep/machine-label-refresh.ts',
  ]),
  module('orchestrator/src/record/record-api-machine-key-claim-routes.ts', [
    'hono',
    'zod',
    '../../../shared/secret-envelope.ts',
    './record-api-config-contract.ts',
    './record-api-wire.ts',
    './record-auth.ts',
    './record-config.ts',
  ]),
  module('orchestrator/src/record/record-api-machine-credential-routes.ts', [
    'hono',
    'zod',
    '../../../shared/brand.ts',
    '../../../shared/record-machine-credential.ts',
    '../../../shared/record-remedies.ts',
    '../../../shared/record-space-membership.ts',
    '../../../shared/record-space-request.ts',
    './record-api-wire.ts',
    './record-auth.ts',
  ]),
  module('orchestrator/src/record/record-machine-key-registration.ts', [
    '../../../shared/brand.ts',
    '../../../shared/credential-machine-trust.ts',
    '../../../shared/machine-key-id.ts',
    '../../../shared/record/schema.ts',
    '../../../shared/record-timestamp.ts',
    './record-config.ts',
    './record-config-error.ts',
  ]),
  module('orchestrator/src/record/record-machine-credentials.ts', [
    '../../../shared/record-machine-credential.ts',
    './record-pool.ts',
  ]),
]
