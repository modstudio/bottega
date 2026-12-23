// concern: machine approve across every record space
/** Approves one joining machine in the relay space, then trusts and wraps it in each other membership space. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { type ConfigClient, ConfigClientError } from '../../../shared/config-client.ts'
import type { ConfigEnvironment } from '../../../shared/config-directory.ts'
import {
  credentialMachineTrustCommands,
  machineApproveCommand,
} from '../../../shared/credential-machine-trust.ts'
import { readHostedConfigIdentity } from '../../../shared/hosted-config-space.ts'
import type { TrustLogKey } from '../../../shared/trust-log.ts'
import {
  approveAndWrap,
  loadVerifiedTrustLog,
  localRecord,
  machineApprove,
  PAIRING_EXCHANGE_FAILED,
  type Ports,
  registeredKeyAgrees,
  type SelectedSpace,
  wrapFailureRemedy,
} from './machine-join.ts'

type SpaceOutcome =
  | { kind: 'approved'; detail: string }
  | { kind: 'skipped'; detail: string }
  | { kind: 'failed'; detail: string }

const cause = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** The refusal for `--all-spaces` combined with `--space`, or null when the options agree. */
export function allSpacesOptionRefusal(options: {
  allSpaces?: boolean
  space?: string
}): string | null {
  if (options.allSpaces && options.space !== undefined)
    return `\`--all-spaces\` and \`--space ${options.space}\` cannot be combined: use \`--all-spaces\` to approve in every space, or \`--space <slug>\` to approve in one`
  return null
}

/** The space `--all-spaces` relays through: this machine's pinned home space, never a flag. */
export async function homeRelaySpace(
  client: ConfigClient,
  env: ConfigEnvironment = process.env,
): Promise<SelectedSpace> {
  const home = readHostedConfigIdentity(env)
  if (!home)
    throw new Error(
      `this machine has no pinned home space to relay through; run \`${PLATFORM_SLUG} machine config machine init --space <slug>\`, or approve one space with \`${machineApproveCommand('<slug>')}\``,
    )
  const membership = (await client.whoami()).memberships.find(
    (candidate) => candidate.space_id.toLowerCase() === home.spaceId,
  )
  if (!membership)
    throw new Error(
      `the signed-in account is not a member of this machine's home space ${home.spaceId}; sign in as the account that owns it with \`${PLATFORM_SLUG} record sign-in --email <email>\`, or approve one space with \`${machineApproveCommand('<slug>')}\``,
    )
  return { spaceId: membership.space_id, slug: membership.slug }
}

function relayRefusal(error: unknown, relay: SelectedSpace): never {
  const missing =
    error instanceof ConfigClientError && (error.status === 404 || error.status === 410)
  const expired = error instanceof Error && error.message.startsWith(PAIRING_EXCHANGE_FAILED)
  if (missing || expired)
    throw new Error(
      `the pairing code did not resolve in record space ${relay.slug}: ${cause(error)}; \`--all-spaces\` relays through this machine's home space, so the joining machine must have joined that space; to approve the space it did join, run \`${machineApproveCommand('<slug>', '<code>')}\` with that space's slug`,
      { cause: error },
    )
  throw error
}

/** What one non-relay space needs for the joining machine, decided from three facts. */
export function otherSpacePlan(facts: {
  approverTrusted: boolean
  joinerRegistered: boolean
  alreadyListed: boolean
}): 'skip' | 'unregistered' | 'wrap-only' | 'add-and-wrap' {
  if (!facts.approverTrusted) return 'skip'
  if (!facts.joinerRegistered) return 'unregistered'
  return facts.alreadyListed ? 'wrap-only' : 'add-and-wrap'
}

async function approveOtherSpace(
  joiner: TrustLogKey,
  selected: SelectedSpace,
  ports: Ports,
): Promise<SpaceOutcome> {
  // The code is spent once the relay finishes, so a retry here trusts the known key directly.
  const retry = wrapFailureRemedy(joiner, selected.slug)
  const { own, registered } = await localRecord(selected, ports)
  const { state: initial } = await loadVerifiedTrustLog(ports, selected)
  const plan = otherSpacePlan({
    approverTrusted: !initial || initial.keys.has(own.keyId),
    joinerRegistered: registeredKeyAgrees(
      registered.find((key) => key.keyId === joiner.keyId),
      joiner,
    ),
    alreadyListed: initial?.keys.has(joiner.keyId) === true,
  })
  if (plan === 'skip')
    return {
      kind: 'skipped',
      detail: `this machine is not trusted by the space machine trust log; have an owner approve it from an approved machine, then, from this machine, run ${retry}`,
    }
  if (plan === 'unregistered')
    return {
      kind: 'failed',
      detail: `the joining machine ${joiner.keyId} is not registered here; on that machine run \`${credentialMachineTrustCommands({ space: selected.slug }).register}\`, then run ${retry}`,
    }
  const alreadyListed = plan === 'wrap-only'
  const approved = await approveAndWrap(
    joiner,
    own,
    selected,
    alreadyListed ? null : initial,
    ports,
  )
  if (approved.failure) throw approved.failure
  return {
    kind: 'approved',
    detail: alreadyListed ? 'already listed; data key wrapped' : '',
  }
}

/** Approve in the relay space, then in every other membership space; one failure never stops the rest. */
export async function machineApproveAllSpaces(
  codeText: string,
  relay: SelectedSpace,
  ports: Ports,
  steps: {
    relay: typeof machineApprove
    other: typeof approveOtherSpace
  } = { relay: machineApprove, other: approveOtherSpace },
): Promise<{ label: string; keyId: string }> {
  const report = (space: SelectedSpace, outcome: SpaceOutcome) =>
    ports.output?.(
      `space ${space.slug}: ${outcome.kind}${outcome.detail ? `: ${outcome.detail}` : ''}`,
    )
  let relayed: Awaited<ReturnType<typeof machineApprove>>
  try {
    relayed = await steps.relay(codeText, relay, ports)
  } catch (error) {
    relayRefusal(error, relay)
  }
  report(relay, {
    kind: 'approved',
    detail: relayed.anchored
      ? ''
      : `not anchored; run \`${PLATFORM_SLUG} machine anchor --space ${relay.slug}\``,
  })
  const failures: string[] = []
  const memberships = (await ports.client.whoami()).memberships.filter(
    (membership) => membership.space_id !== relay.spaceId,
  )
  for (const membership of memberships) {
    const space = { spaceId: membership.space_id, slug: membership.slug }
    let outcome: SpaceOutcome
    try {
      outcome = await steps.other(relayed.joiner, space, ports)
    } catch (error) {
      outcome = { kind: 'failed', detail: cause(error) }
    }
    report(space, outcome)
    if (outcome.kind === 'failed')
      failures.push(
        `space ${space.slug}: ${outcome.detail}; retry with ${wrapFailureRemedy(relayed.joiner, space.slug)}`,
      )
    // A skipped space is not approved either; its detail already carries the owner remedy.
    if (outcome.kind === 'skipped') failures.push(`space ${space.slug}: skipped: ${outcome.detail}`)
  }
  if (failures.length)
    throw new Error(
      `approved in the relay space ${relay.slug}, but ${failures.length} other space(s) were not approved:\n${failures.join('\n')}`,
    )
  return { label: relayed.label, keyId: relayed.keyId }
}
