// concern: architecture manifest
/** SSH host entry module allowlists. */

import { dirname, normalize } from 'node:path'

type SshModule = { file: string; allowed: string[] }
const module = (file: string, allowed: string[]): SshModule => ({
  file,
  allowed: allowed.map((target) =>
    target.startsWith('.') ? normalize(`${dirname(file)}/${target}`) : target,
  ),
})

export const sshModules: SshModule[] = [
  module('orchestrator/src/record/record-api-session-routes.ts', [
    'hono',
    './record-api-invitations.ts',
    './record-api-machine.ts',
    './record-api-ssh-host.ts',
    './record-api-routing-evidence.ts',
    './record-api-sync.ts',
    './record-api-trial-space-routes.ts',
    './record-auth.ts',
  ]),
  module('orchestrator/src/commands/ssh.ts', ['commander', '../ssh/ssh-list.ts']),
  module('orchestrator/src/ssh/ssh-entry.ts', [
    '@noble/curves/ed25519.js',
    '@noble/hashes/sha2.js',
    'cbor2',
    '../../../shared/brand.ts',
    '../../../shared/ssh-host-entry.ts',
    '../../../shared/trust-log.ts',
  ]),
  module('orchestrator/src/ssh/ssh-entry-state.ts', [
    'node:fs',
    'node:path',
    '../../../shared/state-directory.ts',
    './ssh-entry.ts',
  ]),
  module('orchestrator/src/ssh/network-provider-policy.ts', [
    '../../../shared/machine-config.ts',
    '../../../shared/ssh-host-entry.ts',
  ]),
  module('orchestrator/src/ssh/network-provider-adapter.ts', [
    '../../../shared/bounded-process.ts',
    '../../../shared/machine-config.ts',
  ]),
  module('orchestrator/src/ssh/ssh-list.ts', [
    '../../../shared/brand.ts',
    '../../../shared/config-client.ts',
    '../../../shared/refusal.ts',
    '../../../shared/ssh-host-entry.ts',
    '../../../shared/trust-log-keys.ts',
    '../config/hosted-config-call-outcome.ts',
    '../record/record-api-client.ts',
    '../refusal-error.ts',
    './ssh-entry.ts',
    './ssh-entry-state.ts',
  ]),
  module('orchestrator/src/ssh/ssh-machine-key.ts', [
    'node:fs',
    'node:path',
    '../../../shared/bounded-process.ts',
    '../../../shared/refusal.ts',
    '../../../shared/ssh-host-entry.ts',
    '../refusal-error.ts',
  ]),
  module('orchestrator/src/ssh/ssh-publish.ts', [
    'node:os',
    '../../../shared/brand.ts',
    '../../../shared/config-client.ts',
    '../../../shared/credential-machine-trust.ts',
    '../../../shared/machine-config.ts',
    '../../../shared/machine-signing-key.ts',
    '../../../shared/refusal.ts',
    '../../../shared/ssh-host-entry.ts',
    '../../../shared/trust-log-keys.ts',
    '../../../shared/trust-log.ts',
    '../config/hosted-config-call-outcome.ts',
    '../record/machine-identity.ts',
    '../record/record-api-client.ts',
    '../refusal-error.ts',
    './network-provider-adapter.ts',
    './network-provider-policy.ts',
    './ssh-entry.ts',
    './ssh-list.ts',
    './ssh-machine-key.ts',
  ]),
  module('orchestrator/src/record/record-api-client-ssh-host.ts', [
    '../../../shared/ssh-host-entry.ts',
    './record-api-client-paths.ts',
  ]),
  module('orchestrator/src/record/record-api-ssh-host.ts', [
    'hono',
    'zod',
    '../../../shared/brand.ts',
    '../../../shared/ssh-host-entry.ts',
    './record-auth.ts',
  ]),
  module('orchestrator/src/record/record-ssh-host.ts', [
    'bun',
    '../../../shared/record/jsonb-sql.ts',
    '../../../shared/record-timestamp.ts',
    '../../../shared/ssh-host-entry.ts',
    './record-auth.ts',
    './record-pool.ts',
    './record-sync-principal.ts',
  ]),
]
