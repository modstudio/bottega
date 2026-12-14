// concern: cli
/** Refuses the flags the override entry replaced, on every verb that once read one. Knows the rows of REMOVED_OVERRIDE_FLAGS and the entry form; must not pass or record anything. */
import { type Command, Option } from 'commander'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  REMOVED_OVERRIDE_FLAGS,
  type RemovedOverrideFlag,
  renderOverrideEntry,
} from '../../../shared/override-vocabulary.ts'
import { refusal } from '../../../shared/refusal.ts'
import { RefusalError } from '../refusal-error.ts'
import {
  isPassableRefusalCode,
  overrideRemedy,
} from '../refusal-override/refusal-override-policy.ts'

/** The rows that apply to one verb, in table order; none for a verb that never read a removed flag. */
function rowsFor(verb: string): RemovedOverrideFlag[] {
  return REMOVED_OVERRIDE_FLAGS.filter((row) => row.verbs.includes(verb))
}

/** The Commander option a row declares, the one source of the flag's typed name and stored key. */
function optionOf(row: RemovedOverrideFlag): Option {
  return new Option(row.flag).hideHelp()
}

/** Declares the removed flags of a verb hidden on its command, so Commander hands their use to the refusal. */
export function addRemovedFlags(command: Command, verb: string | undefined): Command {
  if (verb) for (const row of rowsFor(verb)) command.addOption(optionOf(row))
  return command
}

/** The remedy a row's refusal carries: the entry form for the code the flag used to pass, with a worked example where the row asks for one. */
function remedyOf(row: RemovedOverrideFlag, verb: string): { kind: 'edit'; text: string } {
  if (!isPassableRefusalCode(row.passes))
    throw new Error(`removed flag ${row.flag} names ${row.passes}, which is not a passable code`)
  const remedy = overrideRemedy(row.passes)
  if (!row.example) return remedy
  const example = renderOverrideEntry({
    bin: PLATFORM_SLUG,
    code: row.passes,
    ruling: 'required',
    followedBy: `${verb} ...`,
  })
  return { kind: 'edit', text: `${remedy.text}; for example ${example}` }
}

/** Refuses a removed flag a verb was given, naming the entry form that replaces it. Records and passes nothing. */
export function refuseRemovedFlags(
  options: Record<string, unknown>,
  verb: string | undefined,
): void {
  if (!verb) return
  const used = rowsFor(verb).filter((row) => options[optionOf(row).attributeName()] !== undefined)
  const first = used[0]
  if (!first) return
  const names = used.map((row) => optionOf(row).long).join(' and ')
  throw new RefusalError(
    refusal(
      first.refusalCode,
      `refusing ${names} on ${verb}: ${used.length === 1 ? 'it was' : 'they were'} removed and pass nothing`,
      remedyOf(first, verb),
    ),
  )
}
