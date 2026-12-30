// concern: architecture-config-store
/** Declares the one config-store module, with no consumer exceptions. */

import { dirname, normalize } from 'node:path'

const module = (file: string, allowed: string[]) => ({
  file,
  allowed: allowed.map((target) =>
    target.startsWith('.') ? normalize(`${dirname(file)}/${target}`) : target,
  ),
})

export const configStoreModules = [
  module('orchestrator/src/config-store/service.fixture.ts', [
    '../../../shared/credential.ts',
    './record-client.ts',
    './service.ts',
  ]),
  module('shared/config-store-read.ts', [
    './bounded-fetch.ts',
    './brand.ts',
    './config-client.ts',
    './config-store.ts',
    './credential.ts',
    './credential-resolution.ts',
    './hosted-config-space.ts',
    './hosted-secret-opening.ts',
    './hosted-secret-row.ts',
    './record-paging-contract.ts',
    './record-api-url.ts',
    './record-remedies.ts',
    './record-request-headers.ts',
    './record-space-membership.ts',
    './record-write-space.ts',
    './trust-log-keys.ts',
  ]),
  module('orchestrator/src/config-store/record-client.ts', [
    '../../../shared/config-store-read.ts',
    '../../../shared/record-request-headers.ts',
  ]),
  module('orchestrator/src/config-store/service.ts', [
    '../../../shared/brand.ts',
    '../../../shared/config-client.ts',
    '../../../shared/config-store-read.ts',
    '../../../shared/config-store.ts',
    './record-client.ts',
    '../../../shared/hosted-secret-opening.ts',
    '../../../shared/hosted-secret-row.ts',
    '../../../shared/secret-envelope.ts',
    '../../../shared/trust-log-keys.ts',
    '../config/credential-presentation.ts',
    '../config/data-key-access.ts',
    '../sandbox/record-connection-env.ts',
    './all-provider-check.ts',
    './config-value-address.ts',
    './provider-check.ts',
  ]),
  module('orchestrator/src/config-store/all-provider-check.ts', [
    '../../../shared/config-store-read.ts',
    './config-value-address.ts',
    './provider-check.ts',
  ]),
  module('orchestrator/src/config-store/config-value-address.ts', [
    '../../../shared/config-store-read.ts',
  ]),
  module('orchestrator/src/config-store/provider-check.ts', [
    '../../../shared/brand.ts',
    '../../../shared/loopback-connection.ts',
    '../config/github-token-path.ts',
  ]),
  module('orchestrator/src/config-store/presentation.ts', ['../../../shared/config-store.ts']),
  module('orchestrator/src/config-store/migrate-decision.ts', [
    '../../../shared/config-client.ts',
    '../../../shared/config-store.ts',
    '../../../shared/credential.ts',
    './service.ts',
  ]),
  module('orchestrator/src/config-store/legacy-reader.ts', [
    '../../../shared/config-client.ts',
    '../../../shared/hosted-secret-row.ts',
    './migrate-decision.ts',
  ]),
  module('orchestrator/src/config-store/migrate-service.ts', [
    './legacy-reader.ts',
    './migrate-decision.ts',
    './config-value-address.ts',
    './service.ts',
  ]),
  module('orchestrator/src/config-store/typed-rotation.ts', [
    '../../../shared/config-store.ts',
    '../../../shared/config-store-read.ts',
    './record-client.ts',
  ]),
  module('orchestrator/src/config-store/hosted-typed-rotation.ts', [
    '../../../shared/bounded-fetch.ts',
    '../../../shared/config-client.ts',
    '../../../shared/config-directory.ts',
    '../../../shared/config-store-read.ts',
    '../../../shared/hosted-config-space.ts',
    '../../../shared/record-api-url.ts',
    '../../../shared/record-remedies.ts',
    '../../../shared/record-session.ts',
    './record-client.ts',
    './typed-rotation.ts',
  ]),
  module('orchestrator/src/config-store/runtime.ts', [
    '../../../shared/bounded-fetch.ts',
    '../../../shared/hosted-secret-row.ts',
    '../../../shared/trust-log-keys.ts',
    '../config/data-key-access.ts',
    '../config/rotation-finish.ts',
    './hosted-typed-rotation.ts',
    '../../../shared/brand.ts',
    '../../../shared/config-client.ts',
    '../../../shared/config-store-read.ts',
    '../../../shared/record-api-url.ts',
    '../../../shared/record-remedies.ts',
    '../../../shared/record-session.ts',
    '../../../shared/record-space-membership.ts',
    '../../../shared/record-write-space.ts',
    '../../../shared/refusal.ts',
    '../config/personal-config-write-destination.ts',
    '../project/projects.ts',
    '../record/record-project-destination-client.ts',
    './record-client.ts',
    './legacy-reader.ts',
    './migrate-service.ts',
    './service.ts',
  ]),
]

const configConsumerImportAllowance = ['orchestrator/src/config-store/typed-rotation.ts'] as const

// These modules implement key custody or legacy key rotation rather than consuming config values.
const configCryptoLayerImportAllowance = [
  'orchestrator/src/config/data-key-access.ts',
  'orchestrator/src/config/machine-identity.ts',
  'orchestrator/src/config/rotation-finish.ts',
  'orchestrator/src/config-store/hosted-typed-rotation.ts',
  'orchestrator/src/record/record-api-machine-key-claim-routes.ts',
  'orchestrator/src/record/record-config.ts',
  'shared/hosted-secret-opening.ts',
  'shared/hosted-secret-row.ts',
  'shared/machine-key-store.ts',
] as const

export function configStoreOnePlaceRule(exactPath: (path: string) => string) {
  return {
    name: 'config-values-have-one-service',
    severity: 'error' as const,
    comment:
      'Config consumers use config-store; only named key-custody and legacy-rotation layers may import crypto primitives.',
    from: {
      path: '^(?:orchestrator|hub|shared)/',
      pathNot: [
        exactPath('shared/config-store.ts'),
        exactPath('shared/config-store-read.ts'),
        exactPath('orchestrator/src/config-store/service.ts'),
        exactPath('orchestrator/src/config-store/runtime.ts'),
        '(?:\\.test|\\.fixture)\\.ts$|^orchestrator/test/',
        ...configConsumerImportAllowance.map(exactPath),
        ...configCryptoLayerImportAllowance.map(exactPath),
      ],
    },
    to: {
      path: [
        'shared/secret-envelope.ts',
        'shared/hosted-secret-opening.ts',
        'orchestrator/src/config-store/record-client.ts',
      ]
        .map(exactPath)
        .join('|'),
    },
  }
}
