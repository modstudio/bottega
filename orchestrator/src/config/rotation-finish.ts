// concern: hosted config data-key rotation completion
import {
  type ConfigClient,
  ConfigClientError,
  type ConfigSecret,
  type DataKey,
} from '../../../shared/config-client.ts'
import { configValueKeyName } from '../../../shared/config-store.ts'
import type { HostedConfigIdentity } from '../../../shared/hosted-config-space.ts'
import {
  missingHostedDataKeyWrapError,
  openHostedSecret,
} from '../../../shared/hosted-secret-opening.ts'
import {
  isHostedSecretNotOpenableHere,
  type localMachine,
} from '../../../shared/hosted-secret-row.ts'
import { openValue, sealValue } from '../../../shared/secret-envelope.ts'
import type { TrustedKeys } from '../../../shared/trust-log-keys.ts'
import type { TypedRotation } from '../config-store/typed-rotation.ts'
import { olderDataKeyIds, rowsBehind } from './config-service-rotation-policy.ts'
import { encoded, openDataKey } from './data-key-access.ts'

type FinishInput = {
  client: ConfigClient
  who: HostedConfigIdentity
  machine: Awaited<ReturnType<typeof localMachine>>
  trust: TrustedKeys
  retry: string
  typed: TypedRotation
}

function legacyLabel(row: ConfigSecret) {
  return `${row.scope}:${row.environment}:${row.key}`
}

async function resealLegacy(input: FinishInput, row: ConfigSecret, key: DataKey, dek: Uint8Array) {
  const { who, client, machine } = input
  const destination = { destinationSpaceId: who.spaceId, projectId: row.projectId ?? null }
  const live = await client.getSecret(row.key, row.scope, row.environment, destination)
  if (live.dekId === key.id) return false
  const sourceKey = await client.getDataKey(live.dekId, machine.keyId, destination)
  const plaintext = await openHostedSecret({
    row: live,
    key: sourceKey,
    machine,
    trust: input.trust,
    expected: row,
    identity: who,
  }).catch(async (error) => {
    if (isHostedSecretNotOpenableHere(error))
      throw await missingHostedDataKeyWrapError(client, who, machine)
    throw error
  })
  const valueContext = {
    spaceId: who.spaceId,
    userId: live.scope === 'user' ? who.userId : null,
    keyName: live.key,
    environment: live.environment,
    dekId: key.id,
    rowVersion: live.rowVersion + 1,
  }
  const envelope = sealValue({ dek, plaintext, valueContext })
  const verified = openValue({ dek, envelope, valueContext })
  if (!Buffer.from(plaintext).equals(verified))
    throw new Error('new legacy envelope failed verification')
  await client.putSecret(
    live.key,
    {
      scope: live.scope,
      environment: live.environment,
      projectId: live.projectId ?? null,
      provider: live.provider ?? null,
      name: live.name ?? null,
      type: live.type ?? null,
      hint: live.hint ?? null,
      mode: live.mode ?? null,
      reachSpaceIds: live.reachSpaceIds ?? null,
      dekId: key.id,
      envelope: encoded(envelope),
      expectedRowId: live.id,
      expectedRowVersion: live.rowVersion,
    },
    destination,
  )
  return true
}

async function retryLegacy(
  input: FinishInput,
  row: ConfigSecret,
  target: () => { key: DataKey; dek: Uint8Array },
  refresh: () => Promise<void>,
) {
  const initial = target()
  try {
    return await resealLegacy(input, row, initial.key, initial.dek)
  } catch (error) {
    if (
      !(error instanceof ConfigClientError) ||
      (error.status !== 409 &&
        !(error.status === 422 && error.error?.includes('data key is absent or retired')))
    )
      throw error
  }
  await refresh()
  const { key, dek } = target()
  return resealLegacy(input, row, key, dek)
}

export class RotationStoppedError extends Error {}

export async function finishRotation(input: FinishInput, initial: DataKey, initialDek: Uint8Array) {
  const { client, machine, who, trust, typed } = input
  const destination = { destinationSpaceId: who.spaceId }
  let key = initial
  let dek = initialDek
  const completed: string[] = []
  const load = async () => ({
    legacy: rowsBehind(await client.listSecrets(null, destination), key.id),
    typed: rowsBehind(await typed.list(who.spaceId), key.id),
  })
  const refresh = async () => {
    const latest = await client.currentDataKey(machine.keyId, destination)
    if (latest.id !== key.id) {
      dek = await openDataKey(latest, who.spaceId, machine, trust)
      key = latest
    }
  }
  const reseal = async (rows: Awaited<ReturnType<typeof load>>) => {
    for (const row of rows.legacy) {
      try {
        if (await retryLegacy(input, row, () => ({ key, dek }), refresh))
          completed.push(legacyLabel(row))
      } catch (error) {
        throw new Error(`${legacyLabel(row)}: ${String(error)}`, { cause: error })
      }
    }
    for (const row of rows.typed) {
      const label = `${row.scope}:${row.environment}:${row.path}#${row.mode}`
      try {
        let attempt = 0
        const changed = await typed.reseal(row, who.spaceId, async () => {
          if (attempt++ > 0) await refresh()
          return {
            id: key.id,
            seal: (existing, value) =>
              encoded(
                sealValue({
                  dek,
                  plaintext: new TextEncoder().encode(value),
                  valueContext: {
                    spaceId: who.spaceId,
                    userId: existing.scope === 'user' ? who.userId : null,
                    keyName: configValueKeyName(existing),
                    environment: existing.environment,
                    dekId: key.id,
                    rowVersion: existing.rowVersion + 1,
                  },
                }),
              ),
          }
        })
        if (changed) completed.push(label)
      } catch (error) {
        throw new Error(`${label}: ${String(error)}`, { cause: error })
      }
    }
  }
  const retire = async () => {
    const retireDekIds = olderDataKeyIds(key, await client.listDataKeys(destination))
    let waiting = 0
    for (const id of retireDekIds)
      waiting += (await client.retireDataKey(id, destination))?.waiting ?? 0
    return waiting
  }
  try {
    await reseal(await load())
    let waiting = await retire()
    let visible = 0
    if (waiting > 0) {
      const rows = await load()
      if (rows.legacy.length + rows.typed.length > 0) {
        await reseal(rows)
        waiting = await retire()
        if (waiting > 0) {
          const remaining = await load()
          visible = remaining.legacy.length + remaining.typed.length
        }
      }
    }
    return { completed, visible, waiting: Math.max(0, waiting - visible) }
  } catch (error) {
    throw new RotationStoppedError(
      `rotation stopped after re-sealing rows [${completed.join(', ')}]: ${error instanceof Error ? error.message : String(error)}; run ${input.retry} again`,
      { cause: error },
    )
  }
}

export function rotationWarnings(result: { visible: number; waiting: number }, retry: string) {
  const warnings: string[] = []
  if (result.visible > 0) {
    const subject =
      result.visible === 1 ? '1 visible secret is' : `${result.visible} visible secrets are`
    warnings.push(`${subject} still on the old key; run ${retry} again.`)
  }
  if (result.waiting > 0) {
    const subject =
      result.waiting === 1
        ? '1 secret of another member is still on the old key; it moves'
        : `${result.waiting} secrets of other members are still on the old key; each moves`
    warnings.push(`${subject} when its owner next saves a config value.`)
  }
  return warnings
}
