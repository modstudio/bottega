// concern: machine join status over the shared credential trust decision
/** Answers "what is left before this machine opens every space of this account". */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  type CredentialMachineTrustFacts,
  credentialMachineTrustCommands,
  credentialMachineTrustSteps,
  machineApproveAllSpacesCommand,
  machineApproveCommand,
} from '../../../shared/credential-machine-trust.ts'
import { recordSignInRemedy } from '../../../shared/record-remedies.ts'
import {
  type GatherProviderCredentialTrustDependencies,
  gatherMembershipCredentialTrustFacts,
} from './provider-credential-trust.ts'

export type MachineJoinStatus = { lines: string[]; allTrusted: boolean }

const signIn = recordSignInRemedy('<email>').argv.join(' ')

type CredentialMachineTrustSpaceReport = {
  space: string
  state: 'trusted' | 'unreadable' | 'other-account' | 'needs-repair'
  headline: string
  /** Ordered next commands; the last one runs on a machine already trusted in the space. */
  steps: string[]
}

/** One space's state and ordered next commands, built from the steps and commands doctor and setup plan name. */
export function credentialMachineTrustSpaceReport(
  facts: CredentialMachineTrustFacts,
): CredentialMachineTrustSpaceReport {
  if (facts.status === 'could-not-check') {
    const commands = credentialMachineTrustCommands({ space: facts.space })
    return {
      space: facts.space,
      state: 'unreadable',
      headline: `unreadable: ${facts.reason}`,
      steps: [commands.register, commands.trust],
    }
  }
  if (facts.ownedByAnotherUser)
    return {
      space: facts.space,
      state: 'other-account',
      headline: 'this machine key belongs to another account; sign back in as that account',
      steps: [],
    }
  const steps = credentialMachineTrustSteps(facts)
  if (!steps.length) return { space: facts.space, state: 'trusted', headline: 'trusted', steps: [] }
  const headline = facts.revoked
    ? 'revoked: this machine needs a new key'
    : facts.trusted
      ? 'trusted, but no data key is wrapped for this machine'
      : facts.registered
        ? 'registered, not trusted'
        : 'not registered, not trusted'
  return { space: facts.space, state: 'needs-repair', headline, steps }
}

/** Render the join checklist for every space; the approver's command closes the list. */
export function joinStatusLines(facts: readonly CredentialMachineTrustFacts[]): MachineJoinStatus {
  const reports = facts.map(credentialMachineTrustSpaceReport)
  const lines: string[] = []
  for (const report of reports) {
    lines.push(`space ${report.space}: ${report.headline}`)
    report.steps.forEach((step, index) => {
      const where =
        index === report.steps.length - 1 ? 'on a machine trusted there' : 'on this machine'
      const condition = report.state === 'unreadable' && index === 0 ? ' (if not registered)' : ''
      lines.push(`  ${index + 1}. ${where}${condition}: ${step}`)
    })
  }
  const approvals = reports
    .filter((report) => report.steps.length)
    .map((report) => machineApproveCommand(report.space))
  if (approvals.length) {
    lines.push('approver, on a machine already trusted, with the code this machine printed:')
    if (approvals.length > 1) lines.push(machineApproveAllSpacesCommand())
    else lines.push(approvals[0]!)
  }
  return { lines, allTrusted: reports.every((report) => report.state === 'trusted') }
}

/** Return the lines to print and whether every membership space is trusted; prints nothing itself. */
export async function machineJoinStatus(
  deps?: GatherProviderCredentialTrustDependencies,
  requested?: string,
): Promise<MachineJoinStatus> {
  const read = await gatherMembershipCredentialTrustFacts(deps, requested)
  if (read.kind === 'signed-out')
    return {
      lines: [`not signed in; run \`${signIn}\`, then \`${PLATFORM_SLUG} machine join status\``],
      allTrusted: false,
    }
  if (read.kind === 'no-machine-key')
    return {
      lines: [
        `this machine has no key; run \`${PLATFORM_SLUG} machine config machine init --space <slug>\`, then \`${PLATFORM_SLUG} machine join status\``,
      ],
      allTrusted: false,
    }
  if (read.kind === 'unreadable')
    return {
      lines: [
        `could not check any record space: ${read.reason}; fix that, or run \`${signIn}\` if the session expired, then \`${PLATFORM_SLUG} machine join status\``,
      ],
      allTrusted: false,
    }
  if (!read.facts.length)
    return {
      lines: [
        `this account has no record space; run \`${signIn}\` with an account that is a member of one`,
      ],
      allTrusted: false,
    }
  return joinStatusLines(read.facts)
}
