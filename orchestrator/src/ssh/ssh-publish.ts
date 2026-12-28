// concern: SSH machine host publication service
/** Gathers adapters, applies pure provider/signing policy, and writes one unchanged-or-new entry. */

import { userInfo } from 'node:os'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { ConfigClient } from '../../../shared/config-client.ts'
import { credentialMachineTrustCommands } from '../../../shared/credential-machine-trust.ts'
import { readMachineValue } from '../../../shared/machine-config.ts'
import { readMachineSigningKey } from '../../../shared/machine-signing-key.ts'
import { refusal } from '../../../shared/refusal.ts'
import { bytesEqual } from '../../../shared/trust-log.ts'
import { verifiedTrustLogForSpace } from '../../../shared/trust-log-keys.ts'
import { machineId, machineNames } from '../record/machine-identity.ts'
import { type RecordApiClient, recordApiClient } from '../record/record-api-client.ts'
import type { StoredSshHost } from '../record/record-api-client-ssh-host.ts'
import { RefusalError } from '../refusal-error.ts'
import { hostedConfigClient } from '../config/hosted-config-call-outcome.ts'
import { readNetworkProviderAddress } from './network-provider-adapter.ts'
import { parseDeclaredSshAddresses, providerAddress } from './network-provider-policy.ts'
import { type SshLogin, signSshHostEntry, type UnsignedSshHostEntry } from './ssh-entry.ts'
import { listAcceptedSshHosts } from './ssh-list.ts'
import { readOrCreateSshMachineKey, readOwnSshHostKey } from './ssh-machine-key.ts'

export type SshPublishResult = { status: 'published' | 'unchanged'; name: string }

type PublishDependencies = {
  client: Pick<RecordApiClient, 'listSshHosts' | 'whoami' | 'writeSshHost'>
  trustClient: Pick<ConfigClient, 'readTrustLog'>
  env: Record<string, string | undefined>
  now(): number
  user(): string
  machineKey(): string
  hostKey(): string
  providerAddress(provider: '' | 'tailscale'): string | null
}

function dependencies(): PublishDependencies {
  return {
    client: recordApiClient(),
    trustClient: hostedConfigClient(),
    env: process.env,
    now: Date.now,
    user: () => userInfo().username,
    machineKey: () => readOrCreateSshMachineKey(),
    hostKey: () => readOwnSshHostKey(),
    providerAddress: readNetworkProviderAddress,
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

function samePublishedContent(left: StoredSshHost, right: UnsignedSshHostEntry): boolean {
  const {
    signature: _signature,
    signedAt: _signedAt,
    status: _status,
    reason: _reason,
    ...stored
  } = left as StoredSshHost & { status?: string; reason?: string }
  const { signedAt: _nextSignedAt, ...next } = right
  return JSON.stringify(stored) === JSON.stringify(next)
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
  const trust = await verifiedTrustLogForSpace(deps.trustClient, identity.personalSpaceId, deps.env)
  if (!trust.state) {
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
  const signing = readMachineSigningKey(deps.env)
  if (!signing) {
    throw new RefusalError(
      refusal('ssh.publish.signing-key-missing', 'machine signing key is not initialized', {
        kind: 'edit',
        text: `run ${credentialMachineTrustCommands({ space: '<slug>' }).init}, then retry ${PLATFORM_SLUG} machine update`,
      }),
    )
  }
  const signer = signerId(trust.state, signing.publicKey)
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
  return { spaceId: identity.personalSpaceId, signer, signing }
}

/** Publish this machine without changing the record when its signed content is unchanged. */
export async function publishCurrentMachineSshHost(
  deps: PublishDependencies = dependencies(),
): Promise<SshPublishResult> {
  const { signer, signing, spaceId } = await publishingAuthority(deps)

  const existing = (await listAcceptedSshHosts(deps.client, deps.env, deps.trustClient)).find(
    (host) => host.machineId === machineId() && host.status === 'accepted',
  )
  const providerValue = readMachineValue('machine.network.provider', deps.env)
  const provider = providerValue === 'tailscale' ? 'tailscale' : ''
  const provided = providerAddress(provider, deps.providerAddress(provider))
  const addresses = [
    ...(provided ? [provided] : []),
    ...parseDeclaredSshAddresses(readMachineValue('machine.ssh.addresses', deps.env)),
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
  const unsigned: UnsignedSshHostEntry = {
    id: existing?.id ?? Bun.randomUUIDv7(),
    spaceId,
    machineId: machineId(),
    name: machineNames().shortName,
    addresses,
    logins: [currentLogin, ...preserved],
    sshPublicKey: deps.machineKey(),
    hostKey: deps.hostKey(),
    tunnelPublicKeys: existing?.tunnelPublicKeys ?? [],
    wakeProvider: readMachineValue('machine.sleep.provider', deps.env) || null,
    signer,
    signedAt: now,
  }
  if (existing && samePublishedContent(existing, unsigned)) {
    return { status: 'unchanged', name: unsigned.name }
  }
  if (existing && now <= existing.signedAt) {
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
  await deps.client.writeSshHost({
    ...signed,
    signature: Buffer.from(signed.signature).toString('base64url'),
  })
  return { status: 'published', name: unsigned.name }
}

export async function bestEffortPublishCurrentMachineSshHost(): Promise<string> {
  try {
    const result = await publishCurrentMachineSshHost()
    return `SSH host ${result.name}: ${result.status}`
  } catch (error) {
    return `SSH host publish skipped: ${error instanceof Error ? error.message : String(error)}; retry ${PLATFORM_SLUG} machine update`
  }
}
