// concern: config-secret-stdin-run
/** Resolves one named secret and streams it to a child without placing it on argv. */

import { startBounded } from '../../../shared/bounded-process.ts'
import { resolveEnvValuesWithHosted } from '../../../shared/env-source.ts'
import { secretResolutionFailure } from '../../../shared/secret-resolution-failure.ts'
import { secretSetRemedy } from './secret-set-policy.ts'

export type SecretStdinRunResult = { exitCode: number; stdout: string; stderr: string }
type SecretResolver = typeof resolveEnvValuesWithHosted
export type SecretStdinSpawn = (
  argv: readonly string[],
  stdin: string,
) => Promise<SecretStdinRunResult>
const spawnSecretStdinChild: SecretStdinSpawn = (argv, stdin) =>
  startBounded(argv, { budget: 'setup-command', stdin })

function mask(value: string, secret: string): string {
  return value.replaceAll(secret, '[secret]')
}

/** Resolve the secret at use time, write it only to stdin, close stdin, and mask captured output. */
export async function runWithSecretOnStdin(
  secretName: string,
  argv: readonly string[],
  spawn: SecretStdinSpawn = spawnSecretStdinChild,
  resolve: SecretResolver = resolveEnvValuesWithHosted,
): Promise<SecretStdinRunResult> {
  let resolution: Awaited<ReturnType<SecretResolver>>
  try {
    resolution = await resolve([secretName])
  } catch (error) {
    throw new Error(
      secretResolutionFailure(error) ?? (error instanceof Error ? error.message : String(error)),
    )
  }
  const secret = resolution.values[secretName]
  if (secret === undefined) {
    throw new Error(`${secretName} does not resolve; run ${secretSetRemedy(secretName, 'user')}`)
  }
  const { exitCode, stdout, stderr } = await spawn(argv, `${secret}\n`)
  return { exitCode, stdout: mask(stdout, secret), stderr: mask(stderr, secret) }
}
