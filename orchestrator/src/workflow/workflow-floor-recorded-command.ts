// concern: workflow floor recorded command
/** Reads a recorded command's argv, platform identity and containment commit. Must not decide floors. */

import type { Database } from 'bun:sqlite'
import { realpathSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { installedBottegaExecutable } from '../../../shared/self-spawn.ts'
import { projectByName } from '../project/projects.ts'
import type { BottegaCommandIdentity } from './workflow-artifact-evidence.ts'
import { classifyCheckoutResolution } from './workflow-checkout-refusal.ts'
import { bottegaVerbArgv } from './workflow-floor.ts'
import type { FloorEvidencePorts } from './workflow-floor-evidence-replay.ts'

export function recordedArgv(raw: string): string[] | null {
  try {
    const value: unknown = JSON.parse(raw)
    if (Array.isArray(value) && value.every((part) => typeof part === 'string')) return value
  } catch {
    // Older and withheld records are not structured argv.
  }
  return null
}

function realpathIfPresent(path: string): string | null {
  try {
    return realpathSync(path)
  } catch {
    return null
  }
}

export function bottegaCommandIdentity(
  executable: string | undefined,
  cwd: string,
  d: Database,
): BottegaCommandIdentity | undefined {
  if (!executable) return undefined
  const resolvedCandidate = realpathIfPresent(
    isAbsolute(executable) ? executable : resolve(cwd, executable),
  )
  const mainCheckout = projectByName(PLATFORM_SLUG, d)?.path
  const mainCheckoutExecutable = mainCheckout
    ? realpathIfPresent(join(mainCheckout, 'bin', PLATFORM_SLUG))
    : null
  const installed = installedBottegaExecutable()
  const installedExecutable = installed ? realpathIfPresent(installed) : null
  return { resolvedCandidate, mainCheckoutExecutable, installedExecutable }
}

/** The platform verbs that land the change, and so may leave a head that is not part of it. */
const LANDING_VERBS: readonly (readonly string[])[] = [
  ['pr', 'merge'],
  ['workflow', 'land', 'merge'],
]

/**
 * A landing command's own exec is also contained by the head it started from. Every other
 * command is judged by the head it left.
 */
function commandContainmentCommit(
  command: {
    kind: string
    argv: string[] | null
    identity: BottegaCommandIdentity | undefined
    headCommit: string | null
    preCommandHeadCommit: string | null
  },
  outsideChange: (commit: string | null) => boolean,
): string | null {
  const { kind, argv, identity, headCommit, preCommandHeadCommit } = command
  const landing =
    kind === 'exec' && LANDING_VERBS.some((verb) => bottegaVerbArgv(argv, verb, identity))
  if (!landing || !preCommandHeadCommit) return headCommit
  return outsideChange(headCommit) && !outsideChange(preCommandHeadCommit)
    ? preCommandHeadCommit
    : headCommit
}

export type CommandCheckoutRow = {
  command: string
  cwd: string
  head_commit: string | null
  pre_command_head_commit: string | null
}

/** The commit every command-artifact path resolves the checkout with. */
export function commandCheckoutCommit(
  kind: 'probe' | 'exec',
  row: CommandCheckoutRow,
  branch: string | null,
  resolveCheckout: NonNullable<FloorEvidencePorts['resolveCheckout']>,
  d: Database,
): string | null {
  const argv = recordedArgv(row.command)
  return commandContainmentCommit(
    {
      kind,
      argv,
      identity: bottegaCommandIdentity(argv?.[0], row.cwd, d),
      headCommit: row.head_commit,
      preCommandHeadCommit: row.pre_command_head_commit,
    },
    (commit) =>
      classifyCheckoutResolution(resolveCheckout(row.cwd, commit, branch)) === 'outside-change',
  )
}
