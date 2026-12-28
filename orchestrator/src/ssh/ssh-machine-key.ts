// concern: local SSH machine key adapter
/** Creates the one machine key only when absent and reads only this machine's server host key. */

import { chmodSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { startBoundedSync } from '../../../shared/bounded-process.ts'

export type SshMachineKeyMaterial = { publicKey: string; hostKey: string }

function requireHome(env: Record<string, string | undefined>): string {
  if (!env.HOME) throw new Error('HOME is unset; set HOME before publishing the SSH host entry')
  return env.HOME
}

function safePublicKey(path: string): string {
  const value = readFileSync(path, 'utf8').trim()
  if (!/^ssh-ed25519 [A-Za-z0-9+/]+={0,2}(?: [A-Za-z0-9][A-Za-z0-9._@+-]*)?$/.test(value)) {
    throw new Error(`refusing SSH public key ${path}: expected one ed25519 public key`)
  }
  return value
}

export function readOrCreateSshMachineKey(
  env: Record<string, string | undefined> = process.env,
  spawn: typeof startBoundedSync = startBoundedSync,
): string {
  const directory = join(requireHome(env), '.ssh')
  const privatePath = join(directory, 'machines_ed25519')
  const publicPath = `${privatePath}.pub`
  const privateExists = existsSync(privatePath)
  const publicExists = existsSync(publicPath)
  if (privateExists !== publicExists) {
    throw new Error(
      `machine key pair is incomplete at ${privatePath}; restore its matching public key from backup, then retry machine update`,
    )
  }
  if (!privateExists) {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    chmodSync(directory, 0o700)
    const result = spawn(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', privatePath], {
      budget: 'setup-command',
    })
    if (result.exitCode !== 0) {
      throw new Error(`ssh-keygen failed with exit ${result.exitCode}; install OpenSSH and retry machine update`)
    }
  }
  if (!statSync(privatePath).isFile()) throw new Error(`machine private key is not a regular file: ${privatePath}`)
  chmodSync(privatePath, 0o600)
  chmodSync(publicPath, 0o600)
  return safePublicKey(publicPath)
}

export function readOwnSshHostKey(path = '/etc/ssh/ssh_host_ed25519_key.pub'): string {
  try {
    return safePublicKey(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`SSH server ed25519 host key is missing at ${path}; configure sshd, then retry machine update`)
    }
    throw error
  }
}
