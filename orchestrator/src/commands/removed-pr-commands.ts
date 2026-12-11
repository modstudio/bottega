// concern: cli
/** Refuses the `pr override` verb the override entry replaced. Knows its name and the entry form; must not pass or record anything. */
import type { Command } from 'commander'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { refusal } from '../../../shared/refusal.ts'
import { RefusalError } from '../refusal-error.ts'
import { overrideRemedy } from '../refusal-override/refusal-override-policy.ts'

/** Declares `pr override` hidden, so Commander hands its use to the refusal below. */
export function addRemovedPrCommands(pr: Command): Command {
  pr.command('override', { hidden: true })
    .allowUnknownOption(true)
    .allowExcessArguments(true)
    .action(() => refuseRemovedPrOverride())
  return pr
}

/** Refuses `pr override`, naming the entry form that replaces it. Records and passes nothing. */
function refuseRemovedPrOverride(): never {
  throw new RefusalError(
    refusal(
      'pull-request.override-removed',
      `refusing ${PLATFORM_SLUG} pr override: the verb was removed and passes nothing`,
      overrideRemedy('pull-request.triage-incomplete'),
    ),
  )
}
