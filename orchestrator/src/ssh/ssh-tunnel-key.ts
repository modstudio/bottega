// concern: shared local SSH tunnel key lifecycle

import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { startBoundedSync } from '../../../shared/bounded-process.ts'
import { acquireKernelLease } from '../project/project-lock.ts'
import { readOrCreateSshKeyPair } from './ssh-machine-key.ts'

export function sshTunnelKeyPath(root: string): string {
  return join(root, 'ssh-tunnels', 'id_ed25519')
}

export function readOrCreateSshTunnelKey(root: string, spawn?: typeof startBoundedSync) {
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const lease = acquireKernelLease(join(root, 'ssh-tunnel-key.lock'))
  try {
    return readOrCreateSshKeyPair(sshTunnelKeyPath(root), 'tunnel', spawn)
  } finally {
    lease.release()
  }
}

export function removeSshTunnelKey(root: string): boolean {
  const path = sshTunnelKeyPath(root)
  const files = [path, `${path}.pub`]
  if (!files.some(existsSync)) return false
  const lease = acquireKernelLease(join(root, 'ssh-tunnel-key.lock'))
  try {
    for (const file of files) rmSync(file, { force: true })
    return true
  } finally {
    lease.release()
  }
}
