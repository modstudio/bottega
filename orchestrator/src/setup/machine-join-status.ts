// concern: machine join status over the shared credential trust decision
/** Answers "what is left before this machine opens every space of this account". */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  type CredentialMachineTrustFacts,
  credentialMachineTrustSpaceReport,
  machineApproveCommand,
} from '../../../shared/credential-machine-trust.ts'
import { recordSignInRemedy } from '../../../shared/record-remedies.ts'
import {
  type GatherProviderCredentialTrustDependencies,
  gatherMembershipCredentialTrustFacts,
} from './provider-credential-trust.ts'

export type MachineJoinStatus = { lines: string[]; allTrusted: boolean }

const signIn = recordSignInRemedy('<email>').argv.join(' ')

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
    for (const approval of approvals) lines.push(approval)
  }
  return { lines, allTrusted: reports.every((report) => report.state === 'trusted') }
}

/** Return the lines to print and whether every membership space is trusted; prints nothing itself. */
export async function machineJoinStatus(
  deps?: GatherProviderCredentialTrustDependencies,
): Promise<MachineJoinStatus> {
  const read = await gatherMembershipCredentialTrustFacts(deps)
  if (read.kind === 'signed-out')
    return {
      lines: [`not signed in; run \`${signIn}\`, then \`${PLATFORM_SLUG} machine join status\``],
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
