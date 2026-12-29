// concern: architecture-record-config
/** Hosted typed-config modules split from the record manifest at its file ceiling. */

import { dirname, normalize } from 'node:path'

const module = (file: string, allowed: string[]) => ({
  file,
  allowed: allowed.map((target) =>
    target.startsWith('.') ? normalize(`${dirname(file)}/${target}`) : target,
  ),
})

export const recordConfigModules = [
  module('orchestrator/src/record/record-config-dek-write.ts', [
    'bun',
    '../../../shared/config-store.ts',
    './record-config-error.ts',
  ]),
  module('orchestrator/src/record/record-api-config-access-routes.ts', [
    'hono',
    'zod',
    './record-auth.ts',
    './record-config.ts',
  ]),
  module('orchestrator/src/record/record-api-config-value-routes.ts', [
    '../../../shared/config-store.ts',
    '../../../shared/credential.ts',
    '../../../shared/record-paging-contract.ts',
    'hono',
    'zod',
    './record-api-config-contract.ts',
    './record-auth.ts',
    './record-config.ts',
    './record-cursor.ts',
  ]),
  module('orchestrator/src/record/record-config-value.ts', [
    'bun',
    '../../../shared/config-store.ts',
    '../../../shared/record/schema.ts',
    '../../../shared/record-paging-contract.ts',
    '../../../shared/record-timestamp.ts',
    './record-config-dek-write.ts',
    './record-config-error.ts',
    './record-config.ts',
  ]),
]
