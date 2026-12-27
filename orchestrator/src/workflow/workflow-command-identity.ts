// concern: workflow command identity
/** Normalizes registered executable forms that represent the same platform command. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { readLeadingOverrideFlags } from '../../../shared/override-vocabulary.ts'
import type { BottegaCommandIdentity } from './workflow-artifact-evidence.ts'

function platformCommandArgv(
  argv: string[] | null,
  identity?: BottegaCommandIdentity,
): string[] | null {
  if (argv === null) return null
  const registeredPath = Boolean(
    identity?.resolvedCandidate &&
      (identity.resolvedCandidate === identity.mainCheckoutExecutable ||
        identity.resolvedCandidate === identity.installedExecutable),
  )
  if (argv[0] !== PLATFORM_SLUG && !registeredPath) return null
  const start = 1 + readLeadingOverrideFlags(argv.slice(1)).length
  return [PLATFORM_SLUG, ...argv.slice(start)]
}

export function bottegaVerbArgv(
  argv: string[] | null,
  verb: readonly string[],
  identity?: BottegaCommandIdentity,
): argv is string[] {
  const command = platformCommandArgv(argv, identity)
  return command !== null && verb.every((part, index) => command[index + 1] === part)
}

export function commandArgvIdentity(argv: string[], identity?: BottegaCommandIdentity): string[] {
  return platformCommandArgv(argv, identity) ?? argv
}
