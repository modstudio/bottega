// concern: cli
/** Refuses the run-start, continue and retry flags the override entry replaced. Knows their names and the entry form; must not pass or record anything. */
import { type Command, Option } from 'commander'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { refusal, renderRefusal } from '../../../shared/refusal.ts'
import { overrideRemedy } from '../refusal-override/refusal-override-policy.ts'

type RunTurnVerb = 'run start' | 'run continue' | 'run retry'

/** Flags these verbs once read; each stays declared, hidden, only so its use earns the refusal below. */
const REMOVED_RUN_FLAGS = ['--override-unbound <reason>', '--from-operator'] as const

/** Declares the removed flags hidden on a verb, so Commander hands their use to the refusal. */
export function addRemovedRunFlags(command: Command): Command {
  for (const flags of REMOVED_RUN_FLAGS) command.addOption(new Option(flags).hideHelp())
  return command
}

/** The removed flags an argv names, before any `--` that ends the options. */
function removedFlagsUsed(argv: readonly string[]): string[] {
  const used = new Set<string>()
  for (const arg of argv) {
    if (arg === '--') break
    if (arg === '--override-unbound' || arg.startsWith('--override-unbound='))
      used.add('--override-unbound')
    if (arg === '--from-operator') used.add('--from-operator')
  }
  return [...used]
}

/** Refuses a removed flag, naming the entry form that replaces it. Records and passes nothing. */
export function refuseRemovedRunFlags(argv: readonly string[], verb: RunTurnVerb): void {
  const used = removedFlagsUsed(argv)
  if (used.length === 0) return
  throw new Error(
    renderRefusal(
      refusal(
        'run.override-unbound-removed',
        `refusing ${used.join(' and ')} on ${verb}: ${used.length === 1 ? 'it was' : 'they were'} removed and pass nothing`,
        {
          kind: 'edit',
          text: `${overrideRemedy('dispatch.unbound-run').text}; for example ${PLATFORM_SLUG} --override dispatch.unbound-run --reason "<why>" --ruling <question id> ${verb} ...`,
        },
      ),
    ),
  )
}
