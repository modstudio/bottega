// concern: machine join status over the shared credential trust decision
/** Answers "what is left before this machine opens every space of this account". */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { credentialMachineTrustStatusLines } from '../../../shared/credential-machine-trust.ts'
import {
  type GatherProviderCredentialTrustDependencies,
  gatherMembershipCredentialTrustFacts,
} from './provider-credential-trust.ts'

export type MachineJoinStatus = { lines: string[]; allTrusted: boolean }

/** Return the lines to print and whether every membership space is trusted; prints nothing itself. */
export async function machineJoinStatus(
  deps?: GatherProviderCredentialTrustDependencies,
): Promise<MachineJoinStatus> {
  const read = await gatherMembershipCredentialTrustFacts(deps)
  if (read.kind === 'signed-out')
    return {
      lines: [
        `not signed in; run \`${PLATFORM_SLUG} record sign-in\`, then \`${PLATFORM_SLUG} machine join status\``,
      ],
      allTrusted: false,
    }
  if (!read.facts.length)
    return {
      lines: [
        `this account has no record space; run \`${PLATFORM_SLUG} record sign-in\` with an account that is a member of one`,
      ],
      allTrusted: false,
    }
  return credentialMachineTrustStatusLines(read.facts)
}
