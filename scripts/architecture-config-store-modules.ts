// concern: architecture-config-store
/** Declares the one config-store module and the P1 allowance that must shrink to empty in P4. */

import { dirname, normalize } from 'node:path'

const module = (file: string, allowed: string[]) => ({
  file,
  allowed: allowed.map((target) =>
    target.startsWith('.') ? normalize(`${dirname(file)}/${target}`) : target,
  ),
})

export const configStoreModules = [
  module('orchestrator/src/config-store/record-client.ts', [
    '../../../shared/config-client.ts',
    '../../../shared/config-store.ts',
    '../../../shared/record-paging-contract.ts',
    '../../../shared/record-request-headers.ts',
  ]),
  module('orchestrator/src/config-store/service.ts', [
    '../../../shared/brand.ts',
    '../../../shared/config-client.ts',
    '../../../shared/config-store.ts',
    './record-client.ts',
    '../../../shared/hosted-secret-opening.ts',
    '../../../shared/hosted-secret-row.ts',
    '../../../shared/secret-envelope.ts',
    '../../../shared/trust-log-keys.ts',
    '../config/credential-presentation.ts',
    '../config/data-key-access.ts',
    './provider-check.ts',
  ]),
  module('orchestrator/src/config-store/provider-check.ts', []),
  module('orchestrator/src/config-store/presentation.ts', ['../../../shared/config-store.ts']),
  module('orchestrator/src/config-store/migrate-decision.ts', [
    '../../../shared/config-client.ts',
    '../../../shared/config-store.ts',
    '../../../shared/credential.ts',
    './service.ts',
  ]),
  module('orchestrator/src/config-store/legacy-reader.ts', [
    '../../../shared/config-client.ts',
    '../../../shared/hosted-secret-opening.ts',
    './migrate-decision.ts',
  ]),
  module('orchestrator/src/config-store/migrate-service.ts', [
    '../../../shared/hosted-secret-opening.ts',
    './legacy-reader.ts',
    './migrate-decision.ts',
    './service.ts',
  ]),
  module('orchestrator/src/config-store/runtime.ts', [
    '../../../shared/bounded-fetch.ts',
    '../../../shared/brand.ts',
    '../../../shared/config-client.ts',
    '../../../shared/hosted-secret-row.ts',
    '../../../shared/record-api-url.ts',
    '../../../shared/record-remedies.ts',
    '../../../shared/record-session.ts',
    '../../../shared/record-space-owner-destination.ts',
    '../../../shared/record-space-membership.ts',
    '../../../shared/record-write-space.ts',
    '../../../shared/trust-log-keys.ts',
    '../config/credential-service.ts',
    '../config/personal-config-write-destination.ts',
    '../project/projects.ts',
    './record-client.ts',
    './legacy-reader.ts',
    './migrate-service.ts',
    './service.ts',
  ]),
]

const primitiveImportAllowance = [
  'hub/src/typed-question-service.ts',
  'orchestrator/src/config/config-service-entry-operations.ts',
  'orchestrator/src/config/config-service.ts',
  'orchestrator/src/config/credential-service.ts',
  'orchestrator/src/config/data-key-access.ts',
  'orchestrator/src/config/named-space-config.ts',
  'orchestrator/src/config/secret-write-target.ts',
  'orchestrator/src/record/record-api-machine-key-claim-routes.ts',
  'orchestrator/src/record/record-config.ts',
  'shared/hosted-secret-opening.ts',
  'shared/hosted-secret-row.ts',
  'shared/hosted-secrets.ts',
  'shared/machine-key-store.ts',
  'shared/typed-question/client.ts',
] as const

export function configStoreOnePlaceRule(exactPath: (path: string) => string) {
  return {
    name: 'config-values-have-one-service',
    severity: 'error' as const,
    comment:
      'Config lookup, sealing, opening, and config_value record calls belong to config-store; the named DEV-2761 P1 allowance only shrinks.',
    from: {
      path: '^(?:orchestrator|hub|shared)/',
      pathNot: [
        exactPath('orchestrator/src/config-store/service.ts'),
        exactPath('orchestrator/src/config-store/runtime.ts'),
        exactPath('orchestrator/src/config-store/legacy-reader.ts'),
        '(?:\\.test|\\.fixture)\\.ts$|^orchestrator/test/',
        ...primitiveImportAllowance.map(exactPath),
      ],
    },
    to: {
      path: [
        'shared/secret-envelope.ts',
        'shared/hosted-secret-opening.ts',
        'shared/credential-value.ts',
        'orchestrator/src/config-store/record-client.ts',
      ]
        .map(exactPath)
        .join('|'),
    },
  }
}
