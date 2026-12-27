// concern: workflow bottega command identity
/** Normalizes the registered executable forms that represent the same bottega command. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { readLeadingOverrideFlags } from '../../../shared/override-vocabulary.ts'
import type { BottegaCommandIdentity } from './workflow-artifact-evidence.ts'

function isBottegaExecutable(
  executable: string,
  identity?: BottegaCommandIdentity,
): boolean {
  const registeredPath = Boolean(
    identity?.resolvedCandidate &&
      (identity.resolvedCandidate === identity.mainCheckoutExecutable ||
        identity.resolvedCandidate === identity.installedExecutable),
  )
  return executable === PLATFORM_SLUG || registeredPath
}

export function bottegaCommandArgv(
  argv: string[] | null,
  identity?: BottegaCommandIdentity,
): string[] | null {
  if (argv === null || !isBottegaExecutable(argv[0] ?? '', identity)) return null
  const start = 1 + readLeadingOverrideFlags(argv.slice(1)).length
  return [PLATFORM_SLUG, ...argv.slice(start)]
}

/** Matches one bottega verb after the adapter has resolved any path-shaped executable. */
export function bottegaVerbArgv(
  argv: string[] | null,
  verb: readonly string[],
  identity?: BottegaCommandIdentity,
): argv is string[] {
  const command = bottegaCommandArgv(argv, identity)
  return command !== null && verb.every((part, index) => command[index + 1] === part)
}
