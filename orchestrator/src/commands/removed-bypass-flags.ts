// concern: cli
/** Refuses the dedicated bypass flags the override entry replaced on doc set, machine migrate and project add|set. Knows their names and the entry form; must not pass or record anything. */
import { type Command, Option } from 'commander'
import { refusal } from '../../../shared/refusal.ts'
import { RefusalError } from '../refusal-error.ts'
import {
  overrideRemedy,
  type PassableRefusalCode,
} from '../refusal-override/refusal-override-policy.ts'

type RemovedBypassFlag = {
  /** The verb that read the flag, as typed after the binary name. */
  verb: string
  /** Commander flag declaration; each stays declared, hidden, only so its use earns the refusal. */
  flags: string
  /** The camelCase key Commander stores the flag under. */
  key: string
  /** The flag as a user types it, for the refusal. */
  name: string
  /** The code of the refusal the flag used to skip. */
  passes: PassableRefusalCode
  /** The code of this removed-flag refusal. */
  code: string
}

const REMOVED_BYPASS_FLAGS: readonly RemovedBypassFlag[] = [
  {
    verb: 'doc set',
    flags: '--force-inject <value>',
    key: 'forceInject',
    name: '--force-inject',
    passes: 'doc.oversized-inject',
    code: 'doc.force-inject-removed',
  },
  {
    verb: 'machine migrate',
    flags: '--force-in-flight <reason>',
    key: 'forceInFlight',
    name: '--force-in-flight',
    passes: 'database.runs-in-flight',
    code: 'database.force-in-flight-removed',
  },
  {
    verb: 'machine migrate',
    flags: '--from-operator',
    key: 'fromOperator',
    name: '--from-operator',
    passes: 'database.runs-in-flight',
    code: 'database.force-in-flight-removed',
  },
  {
    verb: 'project add',
    flags: '--allow-incomplete',
    key: 'allowIncomplete',
    name: '--allow-incomplete',
    passes: 'project.incomplete-declaration',
    code: 'project.allow-incomplete-removed',
  },
  {
    verb: 'project set',
    flags: '--allow-incomplete',
    key: 'allowIncomplete',
    name: '--allow-incomplete',
    passes: 'project.incomplete-declaration',
    code: 'project.allow-incomplete-removed',
  },
]

/** Declares the removed flags hidden on a verb, so Commander hands their use to the refusal. */
export function addRemovedBypassFlags(command: Command, verb: string): Command {
  for (const removed of REMOVED_BYPASS_FLAGS)
    if (removed.verb === verb) command.addOption(new Option(removed.flags).hideHelp())
  return command
}

/** Refuses a removed flag a verb was given, naming the entry form that replaces it. Records and passes nothing. */
export function refuseRemovedBypassFlags(options: Record<string, unknown>, verb: string): void {
  const used = REMOVED_BYPASS_FLAGS.filter(
    (removed) => removed.verb === verb && options[removed.key] !== undefined,
  )
  const first = used[0]
  if (!first) return
  throw new RefusalError(
    refusal(
      first.code,
      `refusing ${used.map((removed) => removed.name).join(' and ')} on ${verb}: ${used.length === 1 ? 'it was' : 'they were'} removed and pass nothing`,
      overrideRemedy(first.passes),
    ),
  )
}
