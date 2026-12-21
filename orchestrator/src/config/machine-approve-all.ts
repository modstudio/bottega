// concern: machine approve across every record space
/** Approves one joining machine in the relay space, then trusts and wraps it in each other membership space. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { ConfigClientError } from '../../../shared/config-client.ts'
import {
  credentialMachineTrustCommands,
  machineApproveCommand,
} from '../../../shared/credential-machine-trust.ts'
import type { TrustLogKey } from '../../../shared/trust-log.ts'
import {
  approveAndWrap,
  loadVerifiedTrustLog,
  localRecord,
  machineApprove,
  type Ports,
  registeredKeyAgrees,
  type SelectedSpace,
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

function relayRefusal(error: unknown, relay: SelectedSpace): never {
  const missing =
    error instanceof ConfigClientError && (error.status === 404 || error.status === 410)
  const expired = error instanceof Error && error.message.startsWith('the pairing exchange failed')
  if (missing || expired)
    throw new Error(
      `the pairing code did not resolve in record space ${relay.slug}: ${cause(error)}; \`--all-spaces\` relays through this machine's default space, so the joining machine must have joined that space; to approve the space it did join, run \`${machineApproveCommand(relay.slug, '<code>')}\` with that space's slug`,
      { cause: error },
    )
  throw error
}

/** The code is spent once the relay finishes, so a retry in another space trusts the known key directly. */
function retryTrustCommand(joiner: TrustLogKey, slug: string): string {
  const trust = credentialMachineTrustCommands({
    space: slug,
    keyId: joiner.keyId,
    publicKey: Buffer.from(joiner.publicKey).toString('base64url'),
  }).trust
  return `\`${trust} --yes\``
}

async function approveOtherSpace(
  joiner: TrustLogKey,
  selected: SelectedSpace,
  ports: Ports,
): Promise<SpaceOutcome> {
  const retry = retryTrustCommand(joiner, selected.slug)
  const { own, registered } = await localRecord(selected, ports)
  const { state: initial } = await loadVerifiedTrustLog(ports, selected)
  if (initial && !initial.keys.has(own.keyId))
    return {
      kind: 'skipped',
      detail: `this machine is not trusted by the space machine trust log; have an owner approve it from an approved machine, then, from this machine, run ${retry}`,
    }
  if (
    !registeredKeyAgrees(
      registered.find((key) => key.keyId === joiner.keyId),
      joiner,
    )
  )
    return {
      kind: 'failed',
      detail: `the joining machine ${joiner.keyId} is not registered here; on that machine run \`${credentialMachineTrustCommands({ space: selected.slug }).register}\`, then run ${retry}`,
    }
  // A key the log already lists needs only its wrap, not a second signed add.
  const alreadyListed = initial?.keys.has(joiner.keyId) === true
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
        `space ${space.slug}: ${outcome.detail}; retry with ${retryTrustCommand(relayed.joiner, space.slug)}`,
      )
  }
  if (failures.length)
    throw new Error(
      `approved in the relay space ${relay.slug}, but ${failures.length} other space(s) failed:\n${failures.join('\n')}`,
    )
  return { label: relayed.label, keyId: relayed.keyId }
}
