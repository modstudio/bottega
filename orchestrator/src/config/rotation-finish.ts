// concern: hosted config data-key rotation completion
import {
  type ConfigClient,
  ConfigClientError,
  type ConfigSecret,
  type DataKey,
} from '../../../shared/config-client.ts'
import type { ConfigEnvironment } from '../../../shared/config-directory.ts'
import type { HostedConfigIdentity } from '../../../shared/hosted-config-space.ts'
import { type localMachine, openHostedSecretRow } from '../../../shared/hosted-secret-row.ts'
import { openValue, sealValue } from '../../../shared/secret-envelope.ts'
import type { TrustedKeys } from '../../../shared/trust-log-keys.ts'
import { hostedTypedRotation } from '../config-store/hosted-typed-rotation.ts'
import { type TypedRotation, typedRowsBehind } from '../config-store/typed-rotation.ts'
import { planRotation } from './config-service-rotation-policy.ts'
import { encoded, openDataKey } from './data-key-access.ts'

type FinishInput = {
  client: ConfigClient
  who: HostedConfigIdentity
  machine: Awaited<ReturnType<typeof localMachine>>
  trust: TrustedKeys
  env: ConfigEnvironment
  retry: string
  typed?: TypedRotation
}

function legacyLabel(row: ConfigSecret) {
  return `${row.scope}:${row.environment}:${row.key}`
}

async function resealLegacy(input: FinishInput, row: ConfigSecret, key: DataKey, dek: Uint8Array) {
  const { who, client, machine } = input
  const destination = { destinationSpaceId: who.spaceId, projectId: row.projectId ?? null }
  const plaintext = await openHostedSecretRow(client, row, destination, machine, who)
  const valueContext = {
    spaceId: who.spaceId,
    userId: row.scope === 'user' ? who.userId : null,
    keyName: row.key,
    environment: row.environment,
    dekId: key.id,
    rowVersion: row.rowVersion + 1,
  }
  const envelope = sealValue({ dek, plaintext, valueContext })
  const verified = openValue({ dek, envelope, valueContext })
  if (!Buffer.from(plaintext).equals(verified))
    throw new Error('new legacy envelope failed verification')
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
      reachSpaceIds: row.reachSpaceIds ?? null,
      dekId: key.id,
      envelope: encoded(envelope),
      expectedRowVersion: row.rowVersion,
    },
    destination,
  )
}

async function retryLegacy(
  input: FinishInput,
  row: ConfigSecret,
  target: () => { key: DataKey; dek: Uint8Array },
  refresh: () => Promise<void>,
) {
  const initial = target()
  try {
    await resealLegacy(input, row, initial.key, initial.dek)
    return true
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
  const latest = await input.client.getSecret(row.key, row.scope, row.environment, {
    destinationSpaceId: input.who.spaceId,
    projectId: row.projectId ?? null,
  })
  if (latest.dekId === key.id) return false
  await resealLegacy(input, latest, key, dek)
  return true
}

export async function finishRotation(input: FinishInput, initial: DataKey, initialDek: Uint8Array) {
  const { client, machine, who, trust } = input
  const destination = { destinationSpaceId: who.spaceId }
  const typed = input.typed ?? hostedTypedRotation(client, input.env)
  let key = initial
  let dek = initialDek
  const completed: string[] = []
  const load = async () => ({
    legacy: (await client.listSecrets(null, destination)).filter((row) => row.dekId !== key.id),
    typed: typedRowsBehind(await typed.list(who.spaceId), key.id),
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
                    keyName: `${existing.path}#${existing.mode}@${existing.environment}`,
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
    const { retireDekIds } = planRotation([], key, await client.listDataKeys(destination))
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
    throw new Error(
      `rotation stopped after re-sealing rows [${completed.join(', ')}]: ${error instanceof Error ? error.message : String(error)}; run ${input.retry} again`,
      { cause: error },
    )
  }
}

export function rotationWarnings(result: { visible: number; waiting: number }, retry: string) {
  const warnings: string[] = []
  if (result.visible > 0)
    warnings.push(`${result.visible} visible secrets are still on the old key; run ${retry} again.`)
  if (result.waiting > 0)
    warnings.push(
      `${result.waiting} secrets of other members are still on the old key; each moves when its owner next saves a config value.`,
    )
  return warnings
}
