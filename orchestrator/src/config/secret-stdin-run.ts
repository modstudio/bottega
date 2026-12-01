// concern: config-secret-stdin-run
/** Resolves one named secret and streams it to a child without placing it on argv. */

import { startBounded } from '../../../shared/bounded-process.ts'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { resolveEnvValuesWithHosted } from '../../../shared/env-source.ts'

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
  const resolution = await resolve([secretName])
  const secret = resolution.values[secretName]
  if (secret === undefined) {
    throw new Error(
      `${secretName} does not resolve; run ${PLATFORM_SLUG} machine config secret set ${secretName}`,
    )
  }
  const { exitCode, stdout, stderr } = await spawn(argv, `${secret}\n`)
  return { exitCode, stdout: mask(stdout, secret), stderr: mask(stderr, secret) }
}
