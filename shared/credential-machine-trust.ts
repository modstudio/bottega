import { PLATFORM_SLUG } from './brand.ts'

export type CheckedCredentialMachineTrustFacts = {
  status: 'checked'
  registered: boolean
  revoked: boolean
  trusted: boolean
  ownedByAnotherUser: boolean
  space: string
  keyId: string
  publicKey: string
}

export type CredentialMachineTrustFacts =
  | CheckedCredentialMachineTrustFacts
  | CouldNotCheckCredentialMachineTrustFacts

export type CouldNotCheckCredentialMachineTrustFacts = {
  status: 'could-not-check'
  space: string
  reason: string
}

export type CredentialMachine = { keyId: string; publicKey: Uint8Array }

/** `machine <verb>` commands use standalone builders; `machine config machine <verb>` commands use credentialMachineTrustCommands. */
export const machineApproveCommand = (space: string, code = '<code>'): string =>
  `${PLATFORM_SLUG} machine approve ${code} --space ${space}`

export const machineJoinCommand = (space: string): string =>
  `${PLATFORM_SLUG} machine join --space ${space}`

export const machineAnchorCommand = (space: string): string =>
  `${PLATFORM_SLUG} machine anchor --space ${space}`

export const machineRecoverCommand = (space: string): string =>
  `${PLATFORM_SLUG} machine recover --space ${space}`

/** Keep every machine credential-trust command spelling in one place. */
export function credentialMachineTrustCommands(input: {
  space: string
  keyId?: string
  publicKey?: string
}) {
  const spaceOption = ` --space ${input.space}`
  return {
    init: `${PLATFORM_SLUG} machine config machine init${spaceOption}`,
    register: `${PLATFORM_SLUG} machine config machine register${spaceOption}`,
    trust: `${PLATFORM_SLUG} machine config machine trust ${input.keyId ?? '<keyId>'} ${input.publicKey ?? '<publicKey>'}${spaceOption}`,
  }
}

/** Derive credential trust facts from one space's record rows and verified trust state. */
export function credentialMachineTrustFacts(input: {
  space: string
  signedInUserId: string
  machine: CredentialMachine
  machineRows: readonly { keyId: string; revokedAt: string | null; userId: string | null }[]
  trust: Readonly<Record<string, unknown>>
}): CheckedCredentialMachineTrustFacts {
  const registration = input.machineRows.find((row) => row.keyId === input.machine.keyId)
  const ownedByAnotherUser =
    registration !== undefined &&
    registration.userId !== null &&
    registration.userId !== input.signedInUserId
  return {
    status: 'checked',
    registered:
      registration !== undefined && registration.revokedAt === null && !ownedByAnotherUser,
    revoked: registration?.revokedAt != null,
    trusted: !ownedByAnotherUser && input.trust[input.machine.keyId] !== undefined,
    ownedByAnotherUser,
    space: input.space,
    keyId: input.machine.keyId,
    publicKey: Buffer.from(input.machine.publicKey).toString('base64url'),
  }
}

/** Order the complete repair for a machine that cannot open credentials in one space. */
export function credentialMachineTrustSteps(facts: CheckedCredentialMachineTrustFacts): string[] {
  const commands = credentialMachineTrustCommands(facts)
  if (facts.ownedByAnotherUser) return []
  if (facts.revoked)
    return [
      commands.init,
      commands.register,
      credentialMachineTrustCommands({ space: facts.space }).trust,
    ]
  if (facts.trusted) return []
  return [...(facts.registered ? [] : [commands.register]), commands.trust]
}

/** Render the trust state, including an honest conditional repair when it could not be checked. */
export function credentialMachineTrustRemedy(
  facts: CouldNotCheckCredentialMachineTrustFacts,
): string
export function credentialMachineTrustRemedy(facts: CredentialMachineTrustFacts): string | null
export function credentialMachineTrustRemedy(facts: CredentialMachineTrustFacts): string | null {
  if (facts.status === 'could-not-check') {
    const commands = credentialMachineTrustCommands({ space: facts.space })
    return `credential trust could not be checked in record space ${facts.space}: ${facts.reason}; if this machine is not registered there, on this machine run \`${commands.register}\`; then from a machine already trusted in that space, run \`${commands.trust}\``
  }
  if (facts.ownedByAnotherUser)
    return `this machine's key in record space ${facts.space} belongs to another account; sign back in as that account. Using this machine under a different account is not supported yet.`
  const steps = credentialMachineTrustSteps(facts)
  if (!steps.length) return null
  if (facts.revoked)
    return `on this machine, run \`${steps[0]}\` to make a new key, then \`${steps[1]}\`; then from a machine already trusted in that space, run \`${steps[2]}\``
  const trust = `from a machine already trusted in that space, run \`${steps.at(-1)}\``
  return steps.length === 1 ? trust : `on this machine, run \`${steps[0]}\`; then ${trust}`
}

export type CredentialMachineTrustSpaceReport = {
  space: string
  state: 'trusted' | 'unreadable' | 'other-account' | 'needs-repair'
  headline: string
  /** Ordered next commands; the last one runs on a machine already trusted in the space. */
  steps: string[]
}

/** One space's state and ordered next commands, the single answer status, doctor and setup plan all read. */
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
    : facts.registered
      ? 'registered, not trusted'
      : 'not registered, not trusted'
  return { space: facts.space, state: 'needs-repair', headline, steps }
}

/** Render the join checklist for every space; the approver's command closes the list. */
export function credentialMachineTrustStatusLines(facts: readonly CredentialMachineTrustFacts[]): {
  lines: string[]
  allTrusted: boolean
} {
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

export function noDataKeyWrapRemedy(input: {
  space: string
  keyId: string
  publicKey: string
}): string {
  const command = credentialMachineTrustCommands(input).trust
  return `this machine has no data-key wrap in record space ${input.space}; from a machine that already opens that space, run \`${command}\``
}

/** Render the actual missing-wrap condition from facts gathered after the failure. */
export function missingDataKeyWrapRemedy(facts: CredentialMachineTrustFacts): string {
  const trustRemedy = credentialMachineTrustRemedy(facts)
  if (facts.status === 'could-not-check') return credentialMachineTrustRemedy(facts)
  if (facts.ownedByAnotherUser) return trustRemedy ?? ''
  return trustRemedy
    ? `this machine is not trusted in record space ${facts.space}; ${trustRemedy}`
    : noDataKeyWrapRemedy(facts)
}
