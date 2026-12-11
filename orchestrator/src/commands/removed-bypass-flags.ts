// concern: cli
/** Refuses the dedicated bypass flags the override entry replaced on doc set, machine migrate and project add|set. Knows their names and the entry form; must not pass or record anything. */
import { type Command, Option } from 'commander'
import { type Refusal, refusal } from '../../../shared/refusal.ts'
import { RefusalError } from '../refusal-error.ts'
import {
  overrideRemedy,
  type PassableRefusalCode,
} from '../refusal-override/refusal-override-policy.ts'

type RemovedCode =
  | 'doc.force-inject-removed'
  | 'database.force-in-flight-removed'
  | 'project.allow-incomplete-removed'

/** The verbs that once read a bypass flag, as typed after the binary name; the one place they are spelled. */
export type RemovedVerb = 'doc set' | 'machine migrate' | 'project add' | 'project set'

const REMOVED_VERBS: readonly string[] = [
  'doc set',
  'machine migrate',
  'project add',
  'project set',
] satisfies readonly RemovedVerb[]

/** Narrows a typed verb to a removed one, or undefined when no flag was removed from it. */
export function removedVerbOf(verb: string): RemovedVerb | undefined {
  return REMOVED_VERBS.includes(verb) ? (verb as RemovedVerb) : undefined
}

type RemovedBypassFlag = {
  /** The verb that read the flag, as typed after the binary name. */
  verb: RemovedVerb
  /** Commander flag declaration; each stays declared, hidden, only so its use earns the refusal. */
  flags: string
  /** The code of the refusal the flag used to skip. */
  passes: PassableRefusalCode
  /** The code of the refusal its use earns. */
  removedCode: RemovedCode
}

const REMOVED_BYPASS_FLAGS: readonly RemovedBypassFlag[] = [
  {
    verb: 'doc set',
    flags: '--force-inject <value>',
    passes: 'doc.oversized-inject',
    removedCode: 'doc.force-inject-removed',
  },
  {
    verb: 'machine migrate',
    flags: '--force-in-flight <reason>',
    passes: 'database.runs-in-flight',
    removedCode: 'database.force-in-flight-removed',
  },
  {
    verb: 'machine migrate',
    flags: '--from-operator',
    passes: 'database.runs-in-flight',
    removedCode: 'database.force-in-flight-removed',
  },
  {
    verb: 'project add',
    flags: '--allow-incomplete',
    passes: 'project.incomplete-declaration',
    removedCode: 'project.allow-incomplete-removed',
  },
  {
    verb: 'project set',
    flags: '--allow-incomplete',
    passes: 'project.incomplete-declaration',
    removedCode: 'project.allow-incomplete-removed',
  },
]

/** The Commander option a row declares, the one source of the flag's typed name and stored key. */
function optionOf(removed: RemovedBypassFlag): Option {
  return new Option(removed.flags).hideHelp()
}

/** Declares the removed flags hidden on a verb, so Commander hands their use to the refusal. */
export function addRemovedBypassFlags(command: Command, verb: RemovedVerb | undefined): Command {
  for (const removed of REMOVED_BYPASS_FLAGS)
    if (removed.verb === verb) command.addOption(optionOf(removed))
  return command
}

/** Refuses a removed flag a verb was given, naming the entry form that replaces it. Records and passes nothing. */
export function refuseRemovedBypassFlags(
  options: Record<string, unknown>,
  verb: RemovedVerb | undefined,
): void {
  if (!verb) return
  const used = REMOVED_BYPASS_FLAGS.filter(
    (removed) => removed.verb === verb && options[optionOf(removed).attributeName()] !== undefined,
  )
  const first = used[0]
  if (!first) return
  const names = used.map((removed) => optionOf(removed).long).join(' and ')
  throw new RefusalError(
    removedFlagRefusal(
      first.removedCode,
      `refusing ${names} on ${verb}: ${used.length === 1 ? 'it was' : 'they were'} removed and pass nothing`,
      overrideRemedy(first.passes),
    ),
  )
}

/** One literal site per code; the switch has no default, so a new `RemovedCode` fails to compile until it is added. */
function removedFlagRefusal(
  code: RemovedCode,
  condition: string,
  remedy: ReturnType<typeof overrideRemedy>,
): Refusal {
  switch (code) {
    case 'doc.force-inject-removed':
      return refusal('doc.force-inject-removed', condition, remedy)
    case 'database.force-in-flight-removed':
      return refusal('database.force-in-flight-removed', condition, remedy)
    case 'project.allow-incomplete-removed':
      return refusal('project.allow-incomplete-removed', condition, remedy)
  }
}
