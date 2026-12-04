// concern: setup-gh-sign-in
/** Resolves and applies GitHub CLI sign-in from the sealed machine configuration. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { secretResolutionFailure } from '../../../shared/secret-resolution-failure.ts'
import {
  type CredentialLookupIdentity,
  type OptionalCredentialResolution,
  resolveOptionalCredential,
} from '../config/credential-service.ts'
import { runWithSecretOnStdin, type SecretStdinRunResult } from '../config/secret-stdin-run.ts'
import { githubTokenSetRemedy } from './setup-github-token.ts'
import {
  commandFailureReason,
  resultFailure,
  SETUP_COMMAND_TIMEOUT_MS,
  type SetupCommandResult,
  type SetupCommandRunner,
} from './setup-mcp.ts'

const GITHUB_TOKEN_IDENTITY = {
  provider: 'github',
  name: null,
  type: 'token',
} as const satisfies CredentialLookupIdentity
const GITHUB_TOKEN_PATH = 'github/token'
const GH_SIGNED_OUT_TEXT = 'not logged into any'
type GitHubTokenResolver = (
  identity: CredentialLookupIdentity,
) => Promise<OptionalCredentialResolution>
export type GitHubTokenProbe =
  | { state: 'resolved' }
  | { state: 'not-set' }
  | { state: 'unreadable'; reason: string }
export type SetupSecretStdinRunner = (
  credentialName: string,
  argv: readonly string[],
) => Promise<SecretStdinRunResult>

async function runWithGitHubTokenOnStdin(
  credentialName: string,
  argv: readonly string[],
): Promise<SecretStdinRunResult> {
  return runWithSecretOnStdin(credentialName, argv, undefined, async () => {
    const result = await resolveOptionalCredential(GITHUB_TOKEN_IDENTITY)
    if (result.state === 'absent')
      throw new Error(`${GITHUB_TOKEN_PATH} does not resolve; run ${githubTokenSetRemedy()}`)
    return {
      values: { [credentialName]: result.value },
      sealedEmpty: [],
    }
  })
}

export async function probeGitHubToken(
  resolve: GitHubTokenResolver = resolveOptionalCredential,
): Promise<GitHubTokenProbe> {
  try {
    return (await resolve(GITHUB_TOKEN_IDENTITY)).state === 'absent'
      ? { state: 'not-set' }
      : { state: 'resolved' }
  } catch (error) {
    return {
      state: 'unreadable',
      reason:
        secretResolutionFailure(error) ?? (error instanceof Error ? error.message : String(error)),
    }
  }
}

export function classifyGitHubAuthStatus(
  result: SetupCommandResult,
): 'signed-in' | 'signed-out' | 'unknown' {
  if (resultFailure(result) === null) return 'signed-in'
  if (
    !result.timedOut &&
    !result.error &&
    result.exitCode !== null &&
    result.exitCode !== 0 &&
    `${result.stdout}\n${result.stderr}`.includes(GH_SIGNED_OUT_TEXT)
  )
    return 'signed-out'
  return 'unknown'
}

/** Re-check before changing auth so setup can never log out a sign-in created after planning. */
export async function applyGitHubSignIn(
  action: { bin: string },
  command: SetupCommandRunner,
  withSecret: SetupSecretStdinRunner = runWithGitHubTokenOnStdin,
): Promise<{ status: 'applied' | 'unchanged'; message: string | null }> {
  const statusArgv = [action.bin, 'auth', 'status', '--hostname', 'github.com']
  const status = command(statusArgv, SETUP_COMMAND_TIMEOUT_MS)
  const authStatus = classifyGitHubAuthStatus(status)
  if (authStatus === 'signed-in') {
    return { status: 'unchanged', message: 'gh is already signed in; skipped gh sign-in' }
  }
  if (authStatus === 'unknown') {
    throw new Error(
      `gh sign-in state could not be established: ${commandFailureReason(status)}; run gh auth status --hostname github.com to inspect it, then re-run ${PLATFORM_SLUG} machine setup apply`,
    )
  }

  const loginArgv = [action.bin, 'auth', 'login', '--hostname', 'github.com', '--with-token']
  const login = await withSecret(GITHUB_TOKEN_PATH, loginArgv)
  if (login.exitCode !== 0) {
    const logoutArgv = [action.bin, 'auth', 'logout', '--hostname', 'github.com']
    const logout = command(logoutArgv, SETUP_COMMAND_TIMEOUT_MS)
    const reason = login.stderr.trim() || `exit code ${login.exitCode}`
    const logoutFailure = resultFailure(logout)
    throw new Error(
      `${GITHUB_TOKEN_PATH} was rejected: ${reason}; replace it with ${githubTokenSetRemedy()}${
        logoutFailure
          ? `; gh auth logout --hostname github.com also failed (${commandFailureReason(logout)}), so gh may still hold the rejected sign-in`
          : ''
      }`,
    )
  }

  const setupArgv = [action.bin, 'auth', 'setup-git']
  const setup = command(setupArgv, SETUP_COMMAND_TIMEOUT_MS)
  if (resultFailure(setup) !== null) {
    throw new Error(`gh refused auth setup-git: ${commandFailureReason(setup)}`)
  }
  return { status: 'applied', message: null }
}
