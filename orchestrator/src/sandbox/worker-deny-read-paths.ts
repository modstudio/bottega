// concern: the private paths no confined worker may read; must not know which sandbox applies them.

import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import type { ConfigEnvironment } from '../../../shared/config-directory.ts'
import { fileBackedSecretPaths } from '../../../shared/file-backed-secret-paths.ts'
import type { Project } from '../project/projects.ts'
import { sshLinkTargets } from './ssh-protected-paths.ts'

/** Operator env file denied by every readonly-lens profile. */
export const READONLY_LENS_OPERATOR_ENV_FILE = '~/.claude/.env'

/** Login keychain paths denied by every readonly-lens profile. */
export const READONLY_LENS_LOGIN_KEYCHAIN_PATHS = [
  '~/Library/Keychains/login.keychain',
  '~/Library/Keychains/login.keychain-db',
] as const

/** Sensitive operator paths denied by every readonly-lens profile. */
export const READONLY_LENS_DENY_PATHS = [
  '~/.ssh', // private SSH keys and host credentials
  '~/.aws', // AWS access keys and session credentials
  READONLY_LENS_OPERATOR_ENV_FILE, // MCP and service tokens
  '~/.config/gcloud', // Google Cloud application credentials
  ...READONLY_LENS_LOGIN_KEYCHAIN_PATHS,
  '~/.local/share/keyrings', // Linux Secret Service keyrings
  '~/.local/share/kwalletd', // KDE Wallet stores
] as const

/** Private paths denied by both worker sandboxes, including symlink targets. */
export function workerDenyReadPaths(
  project: Project | null,
  environment: ConfigEnvironment = process.env,
): string[] {
  const paths = [
    ...READONLY_LENS_DENY_PATHS.map(expandHome).map((path) => resolve(path)),
    ...fileBackedSecretPaths(environment),
    ...sshLinkTargets(homedir()),
    ...resolveSecretPaths(project),
  ]
  const denied = new Set(paths)
  for (const path of paths) {
    try {
      denied.add(realpathSync(path))
    } catch {
      // Keep the lexical denial even when the path has no resolvable target.
    }
  }
  return [...denied]
}

export function expandHome(path: string): string {
  if (path === '~') return homedir()
  return path.startsWith('~/') ? join(homedir(), path.slice(2)) : path
}

export function resolveSecretPaths(project: Project | null): string[] {
  if (!project) return []
  return (project.settings.secretPaths ?? []).map((entry) => {
    const expanded = expandHome(entry)
    return isAbsolute(expanded) ? resolve(expanded) : resolve(project.path, expanded)
  })
}
