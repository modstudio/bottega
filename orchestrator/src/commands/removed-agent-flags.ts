// concern: cli
/** Refuses the agent-set flag the override entry replaced. Knows its name and the entry form; must not pass or record anything. */
import { refusal } from '../../../shared/refusal.ts'
import { RefusalError } from '../refusal-error.ts'
import { overrideRemedy } from '../refusal-override/refusal-override-policy.ts'

/** Refuses `--allow-capacity-loss`, naming the entry form that replaces it. Records and passes nothing. */
export function refuseRemovedAgentFlags(argv: readonly string[]): void {
  const end = argv.indexOf('--')
  if (!(end === -1 ? argv : argv.slice(0, end)).includes('--allow-capacity-loss')) return
  throw new RefusalError(
    refusal(
      'agent.allow-capacity-loss-removed',
      'refusing --allow-capacity-loss on agent set: it was removed and passes nothing',
      overrideRemedy('agent.capacity-loss'),
    ),
  )
}
