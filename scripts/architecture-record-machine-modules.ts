import { dirname, normalize } from 'node:path'
import type { ArchitectureModule } from './architecture.ts'

const module = (file: string, allowed: string[]): ArchitectureModule => ({
  file,
  allowed: allowed.map((target) =>
    target.startsWith('.') ? normalize(`${dirname(file)}/${target}`) : target,
  ),
})

export const recordMachineModules: ArchitectureModule[] = [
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
