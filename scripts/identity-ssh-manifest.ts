import type { ManifestColumn } from './identity-inventory.ts'

export const SSH_EXTERNAL_IDENTIFIERS: readonly ManifestColumn[] = [
  'ssh_host.ssh_public_key',
  'ssh_host.host_key',
  'ssh_host.tunnel_public_keys',
].map((column) => ({
  store: 'hosted',
  column,
  reason: 'SSH public key material issued by ssh-keygen or the SSH server',
}))
