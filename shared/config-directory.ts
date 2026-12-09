import { isAbsolute, join } from 'node:path'
import { PLATFORM_SLUG } from './brand.ts'

export type ConfigEnvironment = Record<string, string | undefined>

/** The platform-specific config override is derived from the one canonical slug. */
export const CONFIG_HOME_ENV = `${PLATFORM_SLUG.toUpperCase()}_CONFIG_HOME`

/** The harness-owned env-file override is derived from the one canonical slug. */
export const HARNESS_ENV_FILE_ENV = `${PLATFORM_SLUG.toUpperCase()}_HARNESS_ENV_FILE`

/** The platform env-file override is derived from the one canonical slug. */
export const PLATFORM_ENV_FILE_ENV = `${PLATFORM_SLUG.toUpperCase()}_PLATFORM_ENV_FILE`

/** The owner-only file holding the machine key when file storage is selected. */
export function machineKeyFilePath(env: ConfigEnvironment): string {
  return join(resolveConfigRoot(env), 'machine-key')
}

/** The owner-only file holding the machine signing key when file storage is selected. */
export function machineSigningKeyFilePath(env: ConfigEnvironment): string {
  return join(resolveConfigRoot(env), 'machine-signing-key')
}

/** The owner-only file holding this machine's hosted-record API key. */
export function recordMachineKeyFilePath(env: ConfigEnvironment): string {
  return join(resolveConfigRoot(env), 'record-machine-key')
}

/** The owner-only directory holding revoked file-backed machine identities. */
export function revokedMachineKeyDirectory(env: ConfigEnvironment): string {
  return join(resolveConfigRoot(env), 'machine-key-revoked')
}

/** Resolve the per-user config root using only the supplied environment. */
export function resolveConfigRoot(env: ConfigEnvironment): string {
  const override = env[CONFIG_HOME_ENV]
  if (override) {
    if (!isAbsolute(override)) {
      throw new Error(
        `${CONFIG_HOME_ENV} must be an absolute config root; set it to an absolute path`,
      )
    }
    return override
  }
  const xdg = env.XDG_CONFIG_HOME
  if (xdg && isAbsolute(xdg)) return join(xdg, PLATFORM_SLUG)
  const home = env.HOME
  if (!home) {
    throw new Error(
      `cannot resolve the ${PLATFORM_SLUG} configuration directory: set HOME, or set ${CONFIG_HOME_ENV} to an absolute config root`,
    )
  }
  return join(home, '.config', PLATFORM_SLUG)
}

export function resolvePlatformEnvFile(env: ConfigEnvironment): string {
  const override = env[PLATFORM_ENV_FILE_ENV]
  if (override !== undefined && override !== '') {
    if (!isAbsolute(override)) {
      throw new Error(
        `${PLATFORM_ENV_FILE_ENV} must be an absolute env-file path; set it to an absolute path or set it to the empty string to disable the platform source`,
      )
    }
    return override
  }
  return join(resolveConfigRoot(env), `${PLATFORM_SLUG}.env`)
}

function resolveHarnessEnvFile(env: ConfigEnvironment): string | null {
  const override = env[HARNESS_ENV_FILE_ENV]
  if (override === '') return null
  if (override !== undefined) {
    if (!isAbsolute(override)) {
      throw new Error(
        `${HARNESS_ENV_FILE_ENV} must be an absolute env-file path; set it to an absolute path or set it to the empty string to disable the harness source`,
      )
    }
    return override
  }
  const home = env.HOME
  if (!home) {
    throw new Error(
      `cannot resolve the harness env file: set HOME, set ${HARNESS_ENV_FILE_ENV} to an absolute path, or set ${HARNESS_ENV_FILE_ENV} to the empty string to disable the harness source`,
    )
  }
  return join(home, '.claude', '.env')
}

/**
 * Env files in increasing specificity: harness first, then platform. Process
 * environment values are more specific than either file and overlay them last.
 */
export function resolveEnvFilePaths(env: ConfigEnvironment): string[] {
  const harness = resolveHarnessEnvFile(env)
  const platform = env[PLATFORM_ENV_FILE_ENV] === '' ? null : resolvePlatformEnvFile(env)
  return [...(harness ? [harness] : []), ...(platform ? [platform] : [])]
}
