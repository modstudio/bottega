// concern: config-secret-run
/** Runs a requested command with an already-resolved environment. */

export type TypedCredentialPath = { path: string; mode: 'live' | 'test' | 'default' }
export type TypedCredentialPathLookup = () => Promise<readonly TypedCredentialPath[]>

/** Run argv with an already-resolved child environment and inherited terminal streams. */
export async function runWithEnvironment(
  argv: readonly string[],
  env: Record<string, string | undefined>,
): Promise<number> {
  const spawned = Bun.spawn([...argv], {
    env,
    stdin: 'inherit',
    stdout: 'inherit',
    stderr: 'inherit',
  })
  return (await spawned.exited) ?? 1
}
