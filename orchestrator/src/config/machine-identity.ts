// concern: machine-config-identity
/** Owns machine encryption identity, trust, and legacy-row rotation during key changes. */
import { hostname } from 'node:os'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type {
  ConfigClient,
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
import { localMachine } from '../../../shared/hosted-secret-row.ts'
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
  wrapDataKey,
} from '../../../shared/secret-envelope.ts'
import { shellQuote } from '../../../shared/shell-quote.ts'
import {
  pinTrustedMachine,
  readTrustList,
  unpinTrustedMachine,
} from '../../../shared/trust-list.ts'
import {
  type TrustedKeys,
  trustedKeysForSpace,
  trustForSpace,
} from '../../../shared/trust-log-keys.ts'
import { hostedTypedRotation } from '../config-store/hosted-typed-rotation.ts'
import type { TypedRotation } from '../config-store/typed-rotation.ts'
import type { MachineNamePair } from '../record/machine-name.ts'
import { claimCurrentMachineNames } from '../record/machine-name-command.ts'
import { shouldRotateAfterRevocation } from './config-service-rotation-policy.ts'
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
import { machineCredentialSpace } from './machine-command-space.ts'
import * as trustRefusal from './machine-trust-refusal.ts'
import { finishRotation, rotationWarnings } from './rotation-finish.ts'
import { appendTrustLogRevoke } from './trust-log-revoke.ts'

async function identity(client: ConfigClient, env: ConfigEnvironment = process.env) {
  return hostedIdentity(client, readHostedConfigIdentity(env))
}

async function unpinRevoked(
  keys: readonly { keyId: string; revokedAt: string | null }[],
  env: ConfigEnvironment = process.env,
) {
  const pinned = await readTrustList(env)
  for (const key of keys)
    if (key.revokedAt && pinned[key.keyId]) await unpinTrustedMachine(key.keyId, env)
}

/** The keys trusted once the target is pinned and revoked pins are gone; a trust log overrides pins. */
function trustAfterPin(
  before: { keys: TrustedKeys; anchored: boolean },
  remote: readonly { keyId: string; revokedAt: string | null }[],
  target: { keyId: string; public_key: string; label: string },
): TrustedKeys {
  if (before.anchored) return before.keys
  const revoked = new Set(remote.filter((key) => key.revokedAt).map((key) => key.keyId))
  const kept = Object.entries(before.keys).filter(([keyId]) => !revoked.has(keyId))
  const { keyId, public_key, label } = target
  return { [keyId]: { public_key, label }, ...Object.fromEntries(kept) }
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
  typed?: TypedRotation,
) {
  const publicBytes = bytes(publicKey)
  if ((await machineKeyId(publicBytes)) !== keyId)
    throw new Error('machine key id does not match public key')
  const machine = await localMachine(env)
  const who = await destinationHostedIdentity(client, { machine, spaceId: selected.spaceId, env })
  const destination = { destinationSpaceId: who.spaceId }
  const keys = await client.listMachineKeys(destination)
  const pinned = await readTrustList(env)
  const registered = keys.find((item) => item.keyId === keyId)
  const refusal = trustRefusal.machineTrustRefusal(keyId, registered, selected.slug)
  if (refusal) throw new Error(refusal)
  const beforePin = await trustForSpace(client, who.spaceId, env)
  const keyIds = { local: machine.keyId, target: keyId }
  const anchoredRefusal = trustRefusal.anchoredTrustRefusal(beforePin, keyIds, selected.slug)
  if (anchoredRefusal) throw new Error(anchoredRefusal)
  const trust = trustAfterPin(beforePin, keys, { keyId, public_key: publicKey, label })
  const before = await client.currentDataKey(machine.keyId, destination).catch((error: unknown) => {
    if (!isNotFound(error)) throw error
    return null
  })
  if (before) await openCurrentKey(client, before, machine, who, trust, true)
  await unpinRevoked(keys, env)
  if (!pinned[keyId]) await pinTrustedMachine(keyId, publicBytes, label, env)
  if (!before) return { added: pinned[keyId] ? 0 : 1, warnings: [] }
  const retry = `\`${PLATFORM_SLUG} machine config machine trust ${keyId} ${shellQuote(publicKey)} --label ${shellQuote(label)} --space ${shellQuote(selected.slug)} --yes\``
  const rotate = shouldRotateAfterRevocation(before, keys)
  const result = await rotateDataKey(
    { client, machine, who, trust, retry, env, typed },
    before,
    rotate,
  )
  const warnings = rotationWarnings(result, retry)
  if (rotate) return { added: 1, warnings }
  const { key, dek } = result
  const recipientKey = await client.getDataKey(key.id, keyId, destination)
  if (recipientKey.wraps.some((wrap) => wrap.recipientKeyId === keyId && trust[wrap.senderKeyId]))
    return { added: 0, warnings }
  const wraps = await wrapsForRecipients(
    dek,
    { spaceId: who.spaceId, dekId: key.id, dekVersion: key.version },
    machine,
    trust,
    [keyId],
  )
  const { added } = await client.addWraps(key.id, wraps, destination)
  return { added, warnings }
}

async function rotateDataKey(
  {
    client,
    machine,
    who,
    trust,
    retry,
    env,
    typed,
  }: {
    client: ConfigClient
    machine: Awaited<ReturnType<typeof localMachine>>
    who: HostedConfigIdentity
    trust: TrustedKeys
    retry: string
    env: ConfigEnvironment
    typed?: TypedRotation
  },
  currentBefore: DataKey,
  rotate: boolean,
) {
  const { spaceId } = who
  const destination = { destinationSpaceId: spaceId }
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
        wraps: await wrapsForRecipients(
          dek,
          { spaceId, dekId, dekVersion: version },
          machine,
          trust,
          wrapRecipientKeyIds(await client.listMachineKeys(destination), trust),
        ),
      },
      destination,
    )
    current = await client.getDataKey(dekId, machine.keyId, destination)
  } else {
    dek = await openDataKey(current, spaceId, machine, trust)
  }
  const result = await finishRotation(
    { client, machine, who, trust, retry, typed: typed ?? hostedTypedRotation(client, env, who) },
    current,
    dek,
  )
  return { ...result, key: current, dek }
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
  const { spaceId } = await machineCredentialSpace(client, requested)
  return destinationHostedIdentity(client, { machine, spaceId })
}

async function openCurrentKey(
  client: ConfigClient,
  current: DataKey,
  machine: Awaited<ReturnType<typeof localMachine>>,
  who: HostedConfigIdentity,
  trust: TrustedKeys,
  named: boolean,
): Promise<Uint8Array> {
  try {
    return await openDataKey(current, who.spaceId, machine, trust)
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
  typed?: TypedRotation,
) {
  const machine = await localMachine()
  if (keyId === machine.keyId)
    throw new Error('cannot revoke this machine own key; revoke it from another trusted machine')
  const who = await revokeIdentity(client, machine, requested)
  const destination = { destinationSpaceId: who.spaceId }
  const trust = await trustedKeysForSpace(client, who.spaceId)
  const before = await client.currentDataKey(machine.keyId, destination)
  const dek = await openCurrentKey(client, before, machine, who, trust, requested !== undefined)
  const remote = await client.listMachineKeys(destination)
  await unpinRevoked(remote)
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
    {
      client,
      machine,
      who,
      trust: trusted,
      retry: revokeRetry(keyId, requested),
      env: process.env,
      typed,
    },
    current,
    shouldRotateAfterRevocation(current, [{ revokedAt: revokedAt ?? null }]),
  )
  return {
    resealed: result.completed,
    credentialDeleted,
    ...((result.visible || result.waiting) && {
      warnings: rotationWarnings(result, revokeRetry(keyId, requested)),
    }),
  }
}

export function revokeRetry(keyId: string, space?: string) {
  return `\`${PLATFORM_SLUG} machine config machine revoke ${keyId}${space ? ` --space ${shellQuote(space)}` : ''}\``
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
