// concern: SSH machine host publication service
/** Gathers adapters, applies pure provider/signing policy, and writes one unchanged-or-new entry. */

import { userInfo } from 'node:os'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { credentialMachineTrustCommands } from '../../../shared/credential-machine-trust.ts'
import {
  MACHINE_NETWORK_PROVIDER_VALUES,
  type NetworkProvider,
  readMachineValue,
} from '../../../shared/machine-config.ts'
import {
  type MachineSigningKeyPair,
  readMachineSigningKey,
} from '../../../shared/machine-signing-key.ts'
import { refusal } from '../../../shared/refusal.ts'
import {
  deserializeSshHostEntry,
  type SerializedSshHostEntry,
  serializedSshHostEntrySchema,
  serializeSshHostEntry,
  unsignedSshHostEntrySchema,
} from '../../../shared/ssh-host-entry.ts'
import type { TrustState } from '../../../shared/trust-log.ts'
import { bytesEqual } from '../../../shared/trust-log.ts'
import { verifiedTrustLogForSpace } from '../../../shared/trust-log-keys.ts'
import { hostedConfigClient } from '../config/hosted-config-call-outcome.ts'
import { machineId, machineNames } from '../record/machine-identity.ts'
import { type RecordApiClient, recordApiClient } from '../record/record-api-client.ts'
import { RefusalError } from '../refusal-error.ts'
import { readNetworkProviderAddress } from './network-provider-adapter.ts'
import { parseDeclaredSshAddresses, providerAddress } from './network-provider-policy.ts'
import {
  decideSshHostEntry,
  type SshLogin,
  signSshHostEntry,
  sshHostEntryContentHash,
  type UnsignedSshHostEntry,
} from './ssh-entry.ts'
import { readEverySshHost } from './ssh-list.ts'
import { readOrCreateSshMachineKey, readOwnSshHostKey } from './ssh-machine-key.ts'

export type SshPublishResult = {
  status: 'published' | 'unchanged'
  name: string
  droppedUnverifiedLogins: boolean
}

export type BestEffortSshPublishOutcome = {
  status: 'published' | 'unchanged' | 'waiting-for-sign-in' | 'skipped'
  message: string
}

export type PublishDependencies = {
  client: Pick<RecordApiClient, 'listSshHosts' | 'whoami' | 'writeSshHost'>
  env: Record<string, string | undefined>
  now(): number
  user(): string
  machineKey(): string
  hostKey(): string
  providerAddress(provider: NetworkProvider): string | null
  identity(): { id: string; shortName: string; formerShortNames: string[] }
  signingKey(): MachineSigningKeyPair | null
  trustState(spaceId: string): Promise<TrustState | null>
  machineValue(
    key: 'machine.network.provider' | 'machine.ssh.addresses' | 'machine.sleep.provider',
  ): string
}

function dependencies(): PublishDependencies {
  return {
    client: recordApiClient(),
    env: process.env,
    now: Date.now,
    user: () => userInfo().username,
    machineKey: () => readOrCreateSshMachineKey(),
    hostKey: () => readOwnSshHostKey(),
    providerAddress: readNetworkProviderAddress,
    identity: () => ({
      id: machineId(),
      shortName: machineNames().shortName,
      formerShortNames: readMachineValue('machine.former_short_names', process.env)
        .split(',')
        .filter(Boolean),
    }),
    signingKey: () => readMachineSigningKey(process.env),
    trustState: async (spaceId) =>
      (await verifiedTrustLogForSpace(hostedConfigClient(), spaceId, process.env)).state,
    machineValue: (key) => readMachineValue(key, process.env),
  }
}

function signerId(
  state: NonNullable<Awaited<ReturnType<typeof verifiedTrustLogForSpace>>['state']>,
  publicKey: Uint8Array,
): string | null {
  for (const [id, trusted] of state.keys) {
    if (bytesEqual(trusted.signingPublicKey, publicKey)) return id
  }
  return null
}

async function publishingAuthority(deps: PublishDependencies) {
  const identity = await deps.client.whoami()
  if (!identity.personalSpaceId) {
    throw new RefusalError(
      refusal('ssh.publish.personal-space-missing', 'record session has no personal space', {
        kind: 'command',
        argv: [PLATFORM_SLUG, 'record', 'sign-in'],
      }),
    )
  }
  const trustState = await deps.trustState(identity.personalSpaceId)
  if (!trustState) {
    throw new RefusalError(
      refusal(
        'ssh.publish.trust-log-unverified',
        'refusing SSH host publish: personal space has no verified trust log',
        {
          kind: 'edit',
          text: `anchor the personal space trust log, then retry ${PLATFORM_SLUG} machine update`,
        },
      ),
    )
  }
  const signing = deps.signingKey()
  if (!signing) {
    throw new RefusalError(
      refusal('ssh.publish.signing-key-missing', 'machine signing key is not initialized', {
        kind: 'edit',
        text: `run ${credentialMachineTrustCommands({ space: '<slug>' }).init}, then retry ${PLATFORM_SLUG} machine update`,
      }),
    )
  }
  const signer = signerId(trustState, signing.publicKey)
  if (!signer) {
    throw new RefusalError(
      refusal(
        'ssh.publish.signer-untrusted',
        'refusing SSH host publish: this machine signing key is not trusted',
        {
          kind: 'edit',
          text: `approve this machine in the personal space, then retry ${PLATFORM_SLUG} machine update`,
        },
      ),
    )
  }
  return { spaceId: identity.personalSpaceId, signer, signing, trustState }
}

function verifiedOwnEntry(
  host: SerializedSshHostEntry,
  names: readonly string[],
  trustState: NonNullable<Awaited<ReturnType<typeof verifiedTrustLogForSpace>>['state']>,
): SerializedSshHostEntry | null {
  const parsed = serializedSshHostEntrySchema.safeParse(host)
  if (!parsed.success) return null
  for (const name of names) {
    const candidate = { ...parsed.data, name }
    const signed = deserializeSshHostEntry(candidate)
    const { signature, ...unsigned } = signed
    if (
      decideSshHostEntry({
        entry: { ...unsigned, signature },
        trustState,
        colliding: false,
      }).accepted
    ) {
      return candidate
    }
  }
  return null
}

function samePublishedContent(left: SerializedSshHostEntry, right: UnsignedSshHostEntry): boolean {
  const { signature: _signature, ...stored } = left
  return (
    sshHostEntryContentHash(stored) ===
    sshHostEntryContentHash({ ...right, signedAt: stored.signedAt })
  )
}

/** Publish this machine without changing the record when its signed content is unchanged. */
export async function publishCurrentMachineSshHost(
  deps: PublishDependencies = dependencies(),
): Promise<SshPublishResult> {
  const { signer, signing, spaceId, trustState } = await publishingAuthority(deps)
  const identity = deps.identity()
  if (!identity.shortName) {
    throw new RefusalError(
      refusal(
        'ssh.publish.short-name-missing',
        'refusing SSH host publish: this machine has no short name',
        {
          kind: 'command',
          argv: [PLATFORM_SLUG, 'machine', 'rename', '--short-name', '<name>'],
        },
      ),
    )
  }
  const existingRaw = (await readEverySshHost(deps.client)).find(
    (host) => host.machineId === identity.id,
  )
  const existing = existingRaw
    ? verifiedOwnEntry(existingRaw, [identity.shortName, ...identity.formerShortNames], trustState)
    : null
  const droppedUnverifiedLogins = Boolean(existingRaw && !existing)
  const providerValue = deps.machineValue('machine.network.provider')
  if (!MACHINE_NETWORK_PROVIDER_VALUES.includes(providerValue as NetworkProvider)) {
    throw new Error(
      `invalid machine.network.provider ${JSON.stringify(providerValue)}: expected empty or tailscale`,
    )
  }
  const provider = providerValue as NetworkProvider
  const provided = providerAddress(provider, deps.providerAddress(provider))
  const addresses = [
    ...(provided ? [provided] : []),
    ...parseDeclaredSshAddresses(deps.machineValue('machine.ssh.addresses')),
  ]
  const currentUser = deps.user()
  const currentLogin: SshLogin = {
    kind: PLATFORM_SLUG,
    user: currentUser,
    default: true,
    allowedMachineIds: 'all',
    approval: 'none',
  }
  const preserved = (existing?.logins ?? []).filter(
    (login) => !(login.kind === PLATFORM_SLUG && login.user === currentUser),
  )
  const now = deps.now()
  const unsigned: UnsignedSshHostEntry = unsignedSshHostEntrySchema.parse({
    id: existingRaw?.id ?? Bun.randomUUIDv7(),
    spaceId,
    machineId: identity.id,
    name: identity.shortName,
    addresses,
    logins: [currentLogin, ...preserved],
    sshPublicKey: deps.machineKey(),
    hostKey: deps.hostKey(),
    tunnelPublicKeys: existing?.tunnelPublicKeys ?? [],
    wakeProvider: deps.machineValue('machine.sleep.provider') || null,
    signer,
    signedAt: now,
  })
  if (existing && samePublishedContent(existing, unsigned)) {
    return { status: 'unchanged', name: unsigned.name, droppedUnverifiedLogins: false }
  }
  if (existingRaw && now <= existingRaw.signedAt) {
    throw new RefusalError(
      refusal(
        'ssh.publish.clock-behind',
        'refusing SSH host publish: this clock is behind the current signed entry',
        {
          kind: 'edit',
          text: `correct the clock, then retry ${PLATFORM_SLUG} machine update`,
        },
      ),
    )
  }
  if (!deps.client.writeSshHost) {
    throw new Error('hosted record does not support SSH host publishing; update the record service')
  }
  const signed = signSshHostEntry(unsigned, signing.privateKey)
  await deps.client.writeSshHost(serializeSshHostEntry(signed))
  return { status: 'published', name: unsigned.name, droppedUnverifiedLogins }
}

export async function bestEffortPublishCurrentMachineSshHost(
  retryCommand: string,
  options: {
    sessionPresent?: boolean
    publish?: () => Promise<SshPublishResult>
  } = {},
): Promise<BestEffortSshPublishOutcome> {
  if (options.sessionPresent === false) {
    return {
      status: 'waiting-for-sign-in',
      message: `SSH host publish waits for record sign-in; retry ${retryCommand}`,
    }
  }
  try {
    const result = await (options.publish ?? publishCurrentMachineSshHost)()
    return {
      status: result.status,
      message: `SSH host ${result.name}: ${result.status}${result.droppedUnverifiedLogins ? '; unverified logins were dropped' : ''}`,
    }
  } catch (error) {
    return {
      status: 'skipped',
      message: `SSH host publish skipped: ${error instanceof Error ? error.message : String(error)}; retry ${retryCommand}`,
    }
  }
}
