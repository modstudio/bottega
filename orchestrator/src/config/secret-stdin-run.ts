// concern: config-secret-stdin-run
/** Resolves one named secret and streams it to a child without placing it on argv. */

import { startBounded } from '../../../shared/bounded-process.ts'
import { secretResolutionFailure } from '../../../shared/secret-resolution-failure.ts'
import { runtimeConfigProject, runtimeConfigStore } from '../config-store/runtime.ts'

export type SecretStdinRunResult = { exitCode: number; stdout: string; stderr: string }
type SecretResolver = (path: string) => Promise<string>
export type SecretStdinSpawn = (
  argv: readonly string[],
  stdin: string,
) => Promise<SecretStdinRunResult>
const spawnSecretStdinChild: SecretStdinSpawn = (argv, stdin) =>
  startBounded(argv, { budget: 'setup-command', stdin })

const resolveConfigPath: SecretResolver = async (path) =>
  (await runtimeConfigStore().getConfig(path, await runtimeConfigProject({}))).value

function mask(value: string, secret: string): string {
  return value.replaceAll(secret, '[secret]')
}

/** Resolve the secret at use time, write it only to stdin, close stdin, and mask captured output. */
export async function runWithSecretOnStdin(
  secretName: string,
  argv: readonly string[],
  spawn: SecretStdinSpawn = spawnSecretStdinChild,
  resolve: SecretResolver = resolveConfigPath,
): Promise<SecretStdinRunResult> {
  let secret: string
  try {
    secret = await resolve(secretName)
  } catch (error) {
    throw new Error(
      secretResolutionFailure(error) ?? (error instanceof Error ? error.message : String(error)),
    )
  }
  const { exitCode, stdout, stderr } = await spawn(argv, `${secret}\n`)
  return { exitCode, stdout: mask(stdout, secret), stderr: mask(stderr, secret) }
}
