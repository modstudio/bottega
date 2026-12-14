// concern: cli
/** Refuses the flags the override entry replaced, on every verb that once read one. Knows the rows of REMOVED_OVERRIDE_FLAGS and the entry form; must not pass or record anything. */
import { type Command, Option } from 'commander'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  REMOVED_OVERRIDE_FLAGS,
  type RemovedOverrideFlag,
  type RemovedRefusalCode,
  renderRemovedFlagRefusal,
} from '../../../shared/override-vocabulary.ts'
import { type Refusal, refusal } from '../../../shared/refusal.ts'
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

/** The entry-form remedy for the code a row's flag used to pass. */
function remedyOf(row: RemovedOverrideFlag): string {
  if (!isPassableRefusalCode(row.passes))
    throw new Error(`removed flag ${row.flag} names ${row.passes}, which is not a passable code`)
  return overrideRemedy(row.passes).text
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
  if (first.refusalCode === 'task.allow-duplicate-removed')
    throw new Error(`${first.flag} is refused by hub, not by this adapter`)
  const rendered = renderRemovedFlagRefusal({
    bin: PLATFORM_SLUG,
    verb,
    used,
    remedy: remedyOf(first),
  })
  throw new RefusalError(
    removedFlagRefusal(first.refusalCode, rendered.condition, {
      kind: 'edit',
      text: rendered.remedy,
    }),
  )
}

/** One literal site per code this concern raises; hub raises the `task new` code itself, and the switch has no default, so a new `RemovedRefusalCode` fails to compile until it is added or excluded. */
function removedFlagRefusal(
  code: Exclude<RemovedRefusalCode, 'task.allow-duplicate-removed'>,
  condition: string,
  remedy: { kind: 'edit'; text: string },
): Refusal {
  switch (code) {
    case 'run.override-unbound-removed':
      return refusal('run.override-unbound-removed', condition, remedy)
    case 'doc.force-inject-removed':
      return refusal('doc.force-inject-removed', condition, remedy)
    case 'database.force-in-flight-removed':
      return refusal('database.force-in-flight-removed', condition, remedy)
    case 'project.allow-incomplete-removed':
      return refusal('project.allow-incomplete-removed', condition, remedy)
    case 'agent.allow-capacity-loss-removed':
      return refusal('agent.allow-capacity-loss-removed', condition, remedy)
    case 'pull-request.create-flag-removed':
      return refusal('pull-request.create-flag-removed', condition, remedy)
  }
}
