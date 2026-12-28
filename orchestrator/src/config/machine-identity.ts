// concern: machine-config-identity
/** Owns machine encryption identity, trust, and legacy-row rotation during key changes. */
import { hostname } from 'node:os'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type {
  ConfigClient,
  ConfigDestination,
  DataKey,
  ConfigWriteDestination as WriteDestination,
} from '../../../shared/config-client.ts'
import type { ConfigEnvironment } from '../../../shared/config-directory.ts'
import { noDataKeyWrapRemedy } from '../../../shared/credential-machine-trust.ts'
import {
  type HostedConfigIdentity,
  hostedConfigSpacePath,
  readHostedConfigIdentity,
  writeHostedConfigIdentity,
} from '../../../shared/hosted-config-space.ts'
import {
  destinationHostedIdentity,
  hostedIdentity,
  missingHostedDataKeyWrapError,
} from '../../../shared/hosted-secret-opening.ts'
import { localMachine, openHostedSecretRow } from '../../../shared/hosted-secret-row.ts'
import { machineKeyId } from '../../../shared/machine-key-id.ts'
import {
  readMachineKey,
  replaceRevokedMachineKey,
  writeMachineKey,
} from '../../../shared/machine-key-store.ts'
import {
  generateMachineSigningKeyPair,
  readMachineSigningKey,
  replaceRevokedMachineSigningKey,
  writeMachineSigningKey,
} from '../../../shared/machine-signing-key.ts'
import {
  pinnedSpaceMismatchRemedy,
  pinnedUserMismatchRemedy,
  RECORD_ACTIVE_SPACE_REMEDY,
} from '../../../shared/record-remedies.ts'
import {
  generateDataKey,
  generateMachineKeyPair,
  sealValue,
  wrapDataKey,
} from '../../../shared/secret-envelope.ts'
import { pinTrustedMachine, unpinTrustedMachine } from '../../../shared/trust-list.ts'
import {
  type TrustedKeys,
  trustedKeysForSpace,
  trustForSpace,
} from '../../../shared/trust-log-keys.ts'
import type { MachineNamePair } from '../record/machine-name.ts'
import { claimCurrentMachineNames } from '../record/machine-name-command.ts'
import { machineCommandSpace, requireMachineCredentialSpace } from './command-space.ts'
import { planRotation, shouldRotateAfterRevocation } from './config-service-rotation-policy.ts'
import {
  bytes,
  claimMachineKey,
  DataKeyWrapAccessError,
  encoded,
  isNotFound,
  openDataKey,
  wrapRecipientKeyIds,
  wrapsForRecipients,
} from './data-key-access.ts'
import { hostedConfigClient } from './hosted-config-call-outcome.ts'
import * as trustRefusal from './machine-trust-refusal.ts'
import { appendTrustLogRevoke } from './trust-log-revoke.ts'

async function identity(client: ConfigClient, env: ConfigEnvironment = process.env) {
  return hostedIdentity(client, readHostedConfigIdentity(env))
}

async function unpinServerRevoked(client: ConfigClient, destination: ConfigDestination = {}) {
  const remote = await client.listMachineKeys(destination)
  for (const key of remote) if (key.revokedAt) await unpinTrustedMachine(key.keyId)
  return remote
}

async function unwrap(
  client: ConfigClient,
  key: DataKey,
  machine?: Awaited<ReturnType<typeof localMachine>>,
  trust?: TrustedKeys,
  destinationSpaceId?: string,
) {
  const local = machine ?? (await localMachine())
  const spaceId = destinationSpaceId ?? (await identity(client)).spaceId
  const trusted = trust ?? (await trustedKeysForSpace(client, spaceId))
  return openDataKey(key, spaceId, local, trusted)
}

async function wrapsFor(
  dek: Uint8Array,
  dekId: string,
  version: number,
  trust: TrustedKeys,
  client: ConfigClient,
  destinationSpaceId?: string,
  env: ConfigEnvironment = process.env,
) {
  const machine = await localMachine(env)
  const spaceId = destinationSpaceId ?? (await identity(client, env)).spaceId
  const recipientKeyIds = wrapRecipientKeyIds(
    await client.listMachineKeys({ destinationSpaceId: spaceId }),
    trust,
  )
  return wrapsForRecipients(
    dek,
    { spaceId, dekId, dekVersion: version },
    machine,
    trust,
    recipientKeyIds,
  )
}

/** The confirmation line machine init prints: the home space this machine is pinned to. */
export const homeSpaceConfirmation = (
  slug: string,
  spaceId: string,
  env: ConfigEnvironment = process.env,
) => `home space: ${slug} (${spaceId}), pinned in ${hostedConfigSpacePath(env)}`

export async function machineInit(
  selectedSpaceId: string,
  label = hostname(),
  client = hostedConfigClient(),
  env: ConfigEnvironment = process.env,
  names?: MachineNamePair,
): Promise<string> {
  const pinned = readHostedConfigIdentity(env)
  const current = await client.whoami()
  if (pinned) {
    if (selectedSpaceId !== pinned.spaceId)
      throw new Error(pinnedSpaceMismatchRemedy(pinned.spaceId, hostedConfigSpacePath(env)))
    if (current.user.id !== pinned.userId)
      throw new Error(pinnedUserMismatchRemedy(pinned.userId, hostedConfigSpacePath(env)))
  }
  const existing = readMachineKey(env)
  let signingPair = readMachineSigningKey(env)
  if (!signingPair) {
    signingPair = generateMachineSigningKeyPair()
    writeMachineSigningKey(signingPair, env)
  }
  let pair = existing ?? (await generateMachineKeyPair())
  let keyId = await machineKeyId(pair.publicKey)
  const destination = { destinationSpaceId: selectedSpaceId }
  if (existing) {
    const registered = (await client.listMachineKeys(destination)).find(
      (key) => key.keyId === keyId,
    )
    if (registered?.revokedAt) {
      const replacement = await generateMachineKeyPair()
      const signingReplacement = generateMachineSigningKeyPair()
      replaceRevokedMachineKey(keyId, replacement, env)
      replaceRevokedMachineSigningKey(keyId, signingReplacement, env)
      await unpinTrustedMachine(keyId, env)
      pair = replacement
      signingPair = signingReplacement
      keyId = await machineKeyId(pair.publicKey)
    }
  } else writeMachineKey(pair, env)
  await pinTrustedMachine(keyId, pair.publicKey, label, env)
  if (!pinned) writeHostedConfigIdentity({ spaceId: selectedSpaceId, userId: current.user.id }, env)
  const registered = await client.registerMachineKey(
    keyId,
    encoded(pair.publicKey),
    label,
    destination,
    encoded(signingPair.publicKey),
  )
  if (registered.userId === null)
    await claimMachineKey(pair, keyId, selectedSpaceId, client, destination)
  if (names) await claimCurrentMachineNames(names)
  return keyId
}

export async function claimCurrentMachineKey(
  client = hostedConfigClient(),
  env: ConfigEnvironment = process.env,
): Promise<void> {
  const pair = readMachineKey(env)
  if (!pair) return
  const keyId = await machineKeyId(pair.publicKey)
  const registered = (await client.listMachineKeys()).find((key) => key.keyId === keyId)
  if (!registered || registered.userId !== null) return
  const current = await client.whoami()
  if (!current.activeSpaceId) throw new Error(RECORD_ACTIVE_SPACE_REMEDY)
  await claimMachineKey(pair, keyId, current.activeSpaceId, client, {
    destinationSpaceId: current.activeSpaceId,
  })
}

export async function machineShow() {
  const machine = await localMachine()
  return { keyId: machine.keyId, publicKey: encoded(machine.publicKey) }
}

export async function machineTrust(
  keyId: string,
  publicKey: string,
  label: string,
  selected: { spaceId: string; slug: string },
  client = hostedConfigClient(),
  env: ConfigEnvironment = process.env,
) {
  const destination = { destinationSpaceId: selected.spaceId }
  const publicBytes = bytes(publicKey)
  if ((await machineKeyId(publicBytes)) !== keyId)
    throw new Error('machine key id does not match public key')
  const keys = await client.listMachineKeys(destination)
  for (const key of keys) if (key.revokedAt) await unpinTrustedMachine(key.keyId, env)
  const registered = keys.find((item) => item.keyId === keyId)
  const refusal = trustRefusal.machineTrustRefusal(keyId, registered, selected.slug)
  if (refusal) throw new Error(refusal)
  const machine = await localMachine(env)
  const beforePin = await trustForSpace(client, selected.spaceId, env)
  const keyIds = { local: machine.keyId, target: keyId }
  const anchoredRefusal = trustRefusal.anchoredTrustRefusal(beforePin, keyIds, selected.slug)
  if (anchoredRefusal) throw new Error(anchoredRefusal)
  await pinTrustedMachine(keyId, publicBytes, label, env)
  const trust = await trustedKeysForSpace(client, selected.spaceId, env)
  const [sender, recipient] = [trust[machine.keyId], trust[keyId]]
  if (!sender) throw new Error('machine is absent from the trust list after pinning')
  if (!recipient) throw new Error(trustRefusal.missingTrustLogKeyRefusal(keyId, selected.slug))
  try {
    const before = await client.currentDataKey(machine.keyId, destination)
    const {
      key: current,
      dek,
      rotated,
    } = await rotateAfterLatestRevocation(
      client,
      machine,
      before,
      keys,
      selected.spaceId,
      destination,
      env,
    )
    if (rotated) return 1
    const wrapped = await wrapDataKey({
      dek,
      wrapContext: { spaceId: selected.spaceId, dekId: current.id, dekVersion: current.version },
      senderPrivateKey: machine.privateKey,
      senderPublicKey: bytes(sender.public_key),
      recipientPublicKey: bytes(recipient.public_key),
    })
    const result = await client.addWraps(
      current.id,
      [
        {
          recipientKeyId: keyId,
          senderKeyId: machine.keyId,
          enc: encoded(wrapped.enc),
          ciphertext: encoded(wrapped.ciphertext),
        },
      ],
      destination,
    )
    return result.added
  } catch (error) {
    if (!isNotFound(error)) throw error
    return 1
  }
}

async function rotateDataKey(
  client: ConfigClient,
  machine: Awaited<ReturnType<typeof localMachine>>,
  currentBefore: DataKey,
  trust: TrustedKeys,
  rotate: boolean,
  selectedSpaceId?: string,
  destination: ConfigDestination = {},
  env: ConfigEnvironment = process.env,
  selectedIdentity?: HostedConfigIdentity,
): Promise<{ key: DataKey; dek: Uint8Array; completed: string[]; rotated: boolean }> {
  const rotationDestination: WriteDestination = {
    ...destination,
    destinationSpaceId: selectedSpaceId ?? (await identity(client, env)).spaceId,
  }
  let current = currentBefore
  let dek: Uint8Array
  if (rotate) {
    dek = generateDataKey()
    const dekId = crypto.randomUUID()
    const version = current.version + 1
    await client.createDataKey(
      {
        dekId,
        version,
        wraps: await wrapsFor(dek, dekId, version, trust, client, selectedSpaceId, env),
      },
      rotationDestination,
    )
    current = await client.getDataKey(dekId, machine.keyId, rotationDestination)
  } else {
    dek = await unwrap(client, current, machine, trust, selectedSpaceId)
  }
  const rows = await client.listSecrets(null, rotationDestination)
  const plan = planRotation(rows, current, await client.listDataKeys(rotationDestination))
  const completed: string[] = []
  try {
    const who = selectedIdentity ?? (await identity(client, env))
    for (const row of plan.reseal) {
      const plaintext = await openHostedSecretRow(
        client,
        row,
        { ...rotationDestination, projectId: row.projectId ?? null },
        machine,
        selectedIdentity,
      )
      const envelope = sealValue({
        dek,
        plaintext,
        valueContext: {
          spaceId: rotationDestination.destinationSpaceId,
          userId: row.scope === 'user' ? who.userId : null,
          keyName: row.key,
          environment: row.environment,
          dekId: current.id,
          rowVersion: row.rowVersion + 1,
        },
      })
      await client.putSecret(
        row.key,
        {
          scope: row.scope,
          environment: row.environment,
          projectId: row.projectId ?? null,
          provider: row.provider ?? null,
          name: row.name ?? null,
          type: row.type ?? null,
          hint: row.hint ?? null,
          mode: row.mode ?? null,
          dekId: current.id,
          envelope: encoded(envelope),
          expectedRowVersion: row.rowVersion,
        },
        { ...rotationDestination, projectId: row.projectId ?? null },
      )
      completed.push(`${row.scope}:${row.environment}:${row.key}`)
    }
    for (const oldId of plan.retireDekIds) await client.retireDataKey(oldId, rotationDestination)
    return { key: current, dek, completed, rotated: rotate }
  } catch (error) {
    throw new Error(
      `rotation stopped after re-sealing rows [${completed.join(', ')}]: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

async function rotateAfterLatestRevocation(
  client: ConfigClient,
  machine: Awaited<ReturnType<typeof localMachine>>,
  current: DataKey,
  remote: readonly { revokedAt: string | null }[],
  selectedSpaceId?: string,
  destination: ConfigDestination = {},
  env: ConfigEnvironment = process.env,
) {
  return rotateDataKey(
    client,
    machine,
    current,
    await trustedKeysForSpace(
      client,
      selectedSpaceId ?? (await identity(client, env)).spaceId,
      env,
    ),
    shouldRotateAfterRevocation(current, remote),
    selectedSpaceId,
    destination,
    env,
  )
}

async function preserveSelfWrap(
  client: ConfigClient,
  machine: Awaited<ReturnType<typeof localMachine>>,
  current: DataKey,
  trust: TrustedKeys,
  dek: Uint8Array,
  destination: WriteDestination,
): Promise<void> {
  if (current.wraps.some((wrap) => wrap.senderKeyId === machine.keyId)) return
  const self = trust[machine.keyId]
  if (!self) throw new Error('this machine is absent from the trust list')
  const wrapped = await wrapDataKey({
    dek,
    wrapContext: {
      spaceId: destination.destinationSpaceId,
      dekId: current.id,
      dekVersion: current.version,
    },
    senderPrivateKey: machine.privateKey,
    senderPublicKey: bytes(self.public_key),
    recipientPublicKey: bytes(self.public_key),
  })
  await client.addWraps(
    current.id,
    [
      {
        recipientKeyId: machine.keyId,
        senderKeyId: machine.keyId,
        enc: encoded(wrapped.enc),
        ciphertext: encoded(wrapped.ciphertext),
      },
    ],
    destination,
  )
}

async function revokeIdentity(
  client: ConfigClient,
  machine: Awaited<ReturnType<typeof localMachine>>,
  requested: string | undefined,
): Promise<HostedConfigIdentity> {
  if (!requested) return identity(client)
  const { spaceId } = await machineCommandSpace('machine config machine revoke', client, requested)
  await requireMachineCredentialSpace(client)
  return destinationHostedIdentity(client, { machine, spaceId })
}

async function openRevocationKey(
  client: ConfigClient,
  current: DataKey,
  machine: Awaited<ReturnType<typeof localMachine>>,
  who: HostedConfigIdentity,
  trust: TrustedKeys,
  named: boolean,
): Promise<Uint8Array> {
  try {
    return await unwrap(client, current, machine, trust, who.spaceId)
  } catch (error) {
    if (named && error instanceof DataKeyWrapAccessError)
      throw await missingHostedDataKeyWrapError(client, who, machine)
    throw error
  }
}

export async function machineRevoke(
  keyId: string,
  client = hostedConfigClient(),
  requested?: string,
): Promise<{ resealed: string[]; credentialDeleted: boolean }> {
  const machine = await localMachine()
  if (keyId === machine.keyId)
    throw new Error('cannot revoke this machine own key; revoke it from another trusted machine')
  const who = await revokeIdentity(client, machine, requested)
  const destination = { destinationSpaceId: who.spaceId }
  const trust = await trustedKeysForSpace(client, who.spaceId)
  const before = await client.currentDataKey(machine.keyId, destination)
  const dek = await openRevocationKey(client, before, machine, who, trust, requested !== undefined)
  const remote = await unpinServerRevoked(client, destination)
  let revokedAt = remote.find((item) => item.keyId === keyId)?.revokedAt
  if (!revokedAt) await preserveSelfWrap(client, machine, before, trust, dek, destination)
  await appendTrustLogRevoke(client, machine.keyId, keyId, who.spaceId)
  if (!revokedAt) {
    await client.revokeMachineKey(keyId, destination)
    revokedAt = (await client.listMachineKeys(destination)).find(
      (item) => item.keyId === keyId,
    )?.revokedAt
  }
  await unpinTrustedMachine(keyId)
  const { deleted: credentialDeleted } = await client.deleteMachineCredential(keyId, destination)
  const current = await client.currentDataKey(machine.keyId, destination)
  const trusted = await trustedKeysForSpace(client, who.spaceId)
  const result = await rotateDataKey(
    client,
    machine,
    current,
    trusted,
    shouldRotateAfterRevocation(current, [{ revokedAt: revokedAt ?? null }]),
    who.spaceId,
    destination,
    process.env,
    who,
  )
  return { resealed: result.completed, credentialDeleted }
}

type NamedSpace = { destination: WriteDestination; slug: string; spaceId: string }

async function namedSpace(
  selected: { spaceId: string; slug: string },
  client: ConfigClient,
  env: ConfigEnvironment,
): Promise<NamedSpace> {
  const current = await client.whoami()
  const pinned = readHostedConfigIdentity(env)
  if (pinned && current.user.id !== pinned.userId)
    throw new Error(pinnedUserMismatchRemedy(pinned.userId, hostedConfigSpacePath(env)))
  return {
    destination: { destinationSpaceId: selected.spaceId },
    slug: selected.slug,
    spaceId: selected.spaceId,
  }
}

async function wrapsForNamedSpace(
  dek: Uint8Array,
  dekId: string,
  space: NamedSpace,
  client: ConfigClient,
  pair: { publicKey: Uint8Array; privateKey: Uint8Array },
  keyId: string,
  env: ConfigEnvironment,
) {
  const [trusted, registered] = await Promise.all([
    trustedKeysForSpace(client, space.spaceId, env),
    client.listMachineKeys(space.destination),
  ])
  return wrapsForRecipients(
    dek,
    { spaceId: space.spaceId, dekId, dekVersion: 1 },
    { ...pair, keyId },
    trusted,
    wrapRecipientKeyIds(registered, trusted),
  )
}

function trustRemedy(space: NamedSpace, keyId: string, publicKey: string): Error {
  return new Error(noDataKeyWrapRemedy({ space: space.slug, keyId, publicKey }))
}

export async function machineRegister(
  selectedSpace: { spaceId: string; slug: string },
  label = hostname(),
  client = hostedConfigClient(),
  env: ConfigEnvironment = process.env,
): Promise<string[]> {
  const pair = readMachineKey(env)
  if (!pair)
    throw new Error(
      `machine key is not initialized; run \`${PLATFORM_SLUG} machine config machine init --space ${selectedSpace.slug}\``,
    )
  const signingPair = readMachineSigningKey(env)
  const keyId = await machineKeyId(pair.publicKey)
  const publicKey = encoded(pair.publicKey)
  const space = await namedSpace(selectedSpace, client, env)
  const existing = (await client.listMachineKeys(space.destination)).find(
    (item) => item.keyId === keyId,
  )
  const registered = await client.registerMachineKey(
    keyId,
    publicKey,
    label,
    space.destination,
    signingPair ? encoded(signingPair.publicKey) : undefined,
  )
  const lines = [existing ? 'already registered' : 'registered']
  if (registered.userId === null) {
    await claimMachineKey(pair, keyId, space.spaceId, client, space.destination)
    lines.push('claimed')
  }
  try {
    const current = await client.currentDataKey(keyId, space.destination)
    if (current.wraps.length === 0) throw trustRemedy(space, keyId, publicKey)
    const trust = await trustForSpace(client, space.spaceId, env)
    try {
      await openDataKey(current, space.spaceId, pair, trust.keys)
    } catch (error) {
      if (!(error instanceof DataKeyWrapAccessError)) throw error
      const wrap = current.wraps[0]
      if (!wrap) throw trustRemedy(space, keyId, publicKey)
      if (trust.anchored)
        throw new Error(
          trustRefusal.anchoredWrapSenderRefusal(current.id, space.slug, wrap.senderKeyId),
        )
      throw new Error(
        `data key ${current.id} in record space ${space.slug} was wrapped by ${wrap.senderKeyId}, which this machine does not trust; pin it with \`${PLATFORM_SLUG} machine config machine trust ${wrap.senderKeyId} <publicKey> --space ${space.slug}\` using that machine's public key from \`${PLATFORM_SLUG} machine config machine show\``,
      )
    }
    lines.push('data key opened')
    return lines
  } catch (error) {
    if (!isNotFound(error)) throw error
  }
  const dek = generateDataKey()
  const dekId = crypto.randomUUID()
  await client.createDataKey(
    {
      dekId,
      version: 1,
      wraps: await wrapsForNamedSpace(dek, dekId, space, client, pair, keyId, env),
    },
    space.destination,
  )
  lines.push('data key created')
  return lines
}

export async function machineTrustInSpace(
  keyId: string,
  publicKey: string,
  label: string,
  selectedSpace: { spaceId: string; slug: string },
  client = hostedConfigClient(),
  env: ConfigEnvironment = process.env,
): Promise<number> {
  const publicBytes = bytes(publicKey)
  if ((await machineKeyId(publicBytes)) !== keyId)
    throw new Error('machine key id does not match public key')
  const space = await namedSpace(selectedSpace, client, env)
  const remote = await client.listMachineKeys(space.destination)
  const registered = remote.find((item) => item.keyId === keyId)
  const refusal = trustRefusal.machineTrustRefusal(keyId, registered, space.slug)
  if (refusal) throw new Error(refusal)
  const pair = readMachineKey(env)
  if (!pair)
    throw new Error(
      `machine key is not initialized; run \`${PLATFORM_SLUG} machine config machine init --space ${selectedSpace.slug}\``,
    )
  const localKeyId = await machineKeyId(pair.publicKey)
  const beforePin = await trustForSpace(client, space.spaceId, env)
  const anchoredRefusal = trustRefusal.anchoredTrustRefusal(
    beforePin,
    { local: localKeyId, target: keyId },
    space.slug,
  )
  if (anchoredRefusal) throw new Error(anchoredRefusal)
  await pinTrustedMachine(keyId, publicBytes, label, env)
  try {
    const current = await client.currentDataKey(localKeyId, space.destination)
    const trusted = await trustedKeysForSpace(client, space.spaceId, env)
    const dek = await openDataKey(current, space.spaceId, pair, trusted)
    const [wrapped] = await wrapsForRecipients(
      dek,
      { spaceId: space.spaceId, dekId: current.id, dekVersion: current.version },
      { ...pair, keyId: localKeyId },
      trusted,
      [keyId],
    )
    const result = await client.addWraps(
      current.id,
      [
        {
          recipientKeyId: keyId,
          senderKeyId: localKeyId,
          enc: wrapped!.enc,
          ciphertext: wrapped!.ciphertext,
        },
      ],
      space.destination,
    )
    return result.added
  } catch (error) {
    if (!isNotFound(error)) throw error
    throw new Error(
      `record space ${space.slug} has no data key yet, so there is nothing to wrap; run \`${PLATFORM_SLUG} machine config machine register --space ${space.slug}\` on this machine to create it, then run this trust again`,
    )
  }
}
