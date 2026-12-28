// concern: local SSH machine key adapter
/** Creates the one machine key only when absent and reads only this machine's server host key. */

import { chmodSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { startBoundedSync } from '../../../shared/bounded-process.ts'
import { refusal } from '../../../shared/refusal.ts'
import { SSH_ED25519_PUBLIC_KEY_PATTERN } from '../../../shared/ssh-host-entry.ts'
import { RefusalError } from '../refusal-error.ts'

function requireHome(env: Record<string, string | undefined>): string {
  if (!env.HOME) throw new Error('HOME is unset; set HOME before publishing the SSH host entry')
  return env.HOME
}

/** The type and key alone: the label is free text that only the key's owner reads, so it is never published. */
function withoutLabel(line: string): string {
  return line.trim().split(' ', 2).join(' ')
}

function safePublicKey(path: string): string {
  const line = readFileSync(path, 'utf8').trim()
  const value = withoutLabel(line)
  if (/[\r\n]/.test(line) || !SSH_ED25519_PUBLIC_KEY_PATTERN.test(value)) {
    throw new RefusalError(
      refusal(
        'ssh.machine-public-key.invalid',
        `refusing SSH public key ${path}: expected one safe ed25519 public key`,
        { kind: 'edit', text: 'restore the matching ed25519 public key from backup' },
      ),
    )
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
      throw new Error(
        `ssh-keygen failed with exit ${result.exitCode}; install OpenSSH and retry machine update`,
      )
    }
  }
  if (!statSync(privatePath).isFile())
    throw new Error(`machine private key is not a regular file: ${privatePath}`)
  chmodSync(privatePath, 0o600)
  chmodSync(publicPath, 0o600)
  const publicKey = safePublicKey(publicPath)
  const derived = spawn(['ssh-keygen', '-y', '-f', privatePath], { budget: 'setup-command' })
  if (derived.exitCode !== 0 || withoutLabel(derived.stdout) !== publicKey) {
    throw new RefusalError(
      refusal(
        'ssh.machine-key.public-mismatch',
        `refusing machine key pair at ${privatePath}: the public key does not match`,
        { kind: 'edit', text: 'restore the matching public key from backup' },
      ),
    )
  }
  return publicKey
}

export function readOwnSshHostKey(path = '/etc/ssh/ssh_host_ed25519_key.pub'): string {
  try {
    return safePublicKey(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(
        `SSH server ed25519 host key is missing at ${path}; configure sshd, then retry machine update`,
      )
    }
    throw error
  }
}
