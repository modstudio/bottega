// concern: setup-gh-sign-in
/** Resolves and applies GitHub CLI sign-in from the sealed machine configuration. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { resolveEnvValuesWithHosted } from '../../../shared/env-source.ts'
import { runWithSecretOnStdin, type SecretStdinRunResult } from '../config/secret-stdin-run.ts'
import {
  commandFailureReason,
  SETUP_COMMAND_TIMEOUT_MS,
  type SetupCommandRunner,
} from './setup-mcp.ts'

export const GITHUB_TOKEN_SECRET = 'github-token'
const SECRET_REMEDY = `${PLATFORM_SLUG} machine config secret set ${GITHUB_TOKEN_SECRET}`
export type SetupSecretStdinRunner = (
  secretName: string,
  argv: readonly string[],
) => Promise<SecretStdinRunResult>

export async function githubTokenResolves(
  resolve: typeof resolveEnvValuesWithHosted = resolveEnvValuesWithHosted,
): Promise<boolean> {
  try {
    return (await resolve([GITHUB_TOKEN_SECRET])).values[GITHUB_TOKEN_SECRET] !== undefined
  } catch {
    return false
  }
}

function succeeded(result: ReturnType<SetupCommandRunner>): boolean {
  return result.exitCode === 0 && !result.timedOut && !result.error
}

/** Re-check before changing auth so setup can never log out a sign-in created after planning. */
export async function applyGitHubSignIn(
  action: { bin: string },
  command: SetupCommandRunner,
  withSecret: SetupSecretStdinRunner = runWithSecretOnStdin,
): Promise<{ status: 'applied' | 'unchanged'; message: string | null }> {
  const statusArgv = [action.bin, 'auth', 'status', '--hostname', 'github.com']
  if (succeeded(command(statusArgv, SETUP_COMMAND_TIMEOUT_MS))) {
    return { status: 'unchanged', message: 'gh is already signed in; skipped gh sign-in' }
  }

  const loginArgv = [action.bin, 'auth', 'login', '--hostname', 'github.com', '--with-token']
  const login = await withSecret(GITHUB_TOKEN_SECRET, loginArgv)
  if (login.exitCode !== 0) {
    command([action.bin, 'auth', 'logout', '--hostname', 'github.com'], SETUP_COMMAND_TIMEOUT_MS)
    throw new Error(`${GITHUB_TOKEN_SECRET} was rejected; replace it with ${SECRET_REMEDY}`)
  }

  const setupArgv = [action.bin, 'auth', 'setup-git']
  const setup = command(setupArgv, SETUP_COMMAND_TIMEOUT_MS)
  if (!succeeded(setup)) {
    throw new Error(`gh refused auth setup-git: ${commandFailureReason(setup)}`)
  }
  return { status: 'applied', message: null }
}

