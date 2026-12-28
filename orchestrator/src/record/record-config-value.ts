// concern: record-config-value
/** Owns tenant-bound config_value persistence. Plaintext secret values never reach this adapter. */

import { lockWritableDataKey } from './record-config-dek-write.ts'
import type { SQL } from 'bun'
import type { ConfigType } from '../../../shared/config-store.ts'
import { newRecordId } from '../../../shared/record/schema.ts'
import { CONFIG_VALUES_PAGE_LIMIT } from '../../../shared/record-paging-contract.ts'
import { recordIso } from '../../../shared/record-timestamp.ts'
import { type ConfigScope, type ConfigTenant, tenant } from './record-config.ts'
import { ConfigServiceError } from './record-config-error.ts'

export type ConfigValueRecord = {
  id: string
  path: string
  variable: string
  type: ConfigType
  mode: string
  environment: string
  scope: ConfigScope
  projectId: string | null
  reachSpaceIds: string[] | null
  plainValue?: string
  envelope?: Uint8Array
  dekId: string | null
  hint: string | null
  rowVersion: number
  updatedAt: string
}

export type ConfigValueWrite = {
  path: string
  variable: string
  type: ConfigType
  mode: string
  environment: string
  scope: ConfigScope
  projectId?: string | null
  reachSpaceIds?: string[] | null
  plainValue?: string | null
  envelope?: Uint8Array | null
  dekId?: string | null
  hint?: string | null
  expectedRowVersion: number | null
}

const bytes = (value: unknown) => new Uint8Array(value as ArrayBufferLike)
const row = (value: Record<string, unknown>): ConfigValueRecord => ({
  id: String(value.id),
  path: String(value.path),
  variable: String(value.variable),
  type: String(value.type) as ConfigType,
  mode: String(value.mode),
  environment: String(value.environment),
  scope: value.user_id == null ? 'space' : 'user',
  projectId: value.project_id == null ? null : String(value.project_id),
  reachSpaceIds: value.reach_space_ids == null ? null : (value.reach_space_ids as string[]),
  ...(value.plain_value == null ? {} : { plainValue: String(value.plain_value) }),
  ...(value.envelope == null ? {} : { envelope: bytes(value.envelope) }),
  dekId: value.dek_id == null ? null : String(value.dek_id),
  hint: value.hint == null ? null : String(value.hint),
  rowVersion: Number(value.row_version),
  updatedAt: recordIso(value.updated_at),
})

const userId = (input: ConfigTenant, scope: ConfigScope) => (scope === 'user' ? input.userId : null)

async function selected(
  tx: SQL,
  input: ConfigTenant &
    Pick<ConfigValueWrite, 'path' | 'mode' | 'environment' | 'scope' | 'projectId'>,
  lock = false,
) {
  const rows = await tx.unsafe(
    `SELECT * FROM config_value
     WHERE space_id=$1::uuid AND user_id IS NOT DISTINCT FROM $2::uuid
       AND project_id IS NOT DISTINCT FROM $3::uuid AND path=$4 AND mode=$5 AND environment=$6
     ${lock ? 'FOR UPDATE' : ''}`,
    [
      input.spaceId,
      userId(input, input.scope),
      input.projectId ?? null,
      input.path,
      input.mode,
      input.environment,
    ],
  )
  return rows[0] as Record<string, unknown> | undefined
}

export async function listConfigValues(
  input: ConfigTenant & {
    projectId?: string | null
    path?: string
    mode?: string
    environment?: string
    limit?: number
    after?: string | null
  },
): Promise<ConfigValueRecord[]> {
  const limit = input.limit ?? CONFIG_VALUES_PAGE_LIMIT
  return tenant(input, async (tx) => {
    const rows = await tx`
      SELECT id,path,variable,type,mode,environment,user_id,project_id,reach_space_ids,
        plain_value,dek_id,hint,row_version,updated_at
      FROM config_value
      WHERE space_id=${input.spaceId}::uuid
        AND (${input.projectId === undefined} OR project_id IS NOT DISTINCT FROM ${input.projectId ?? null}::uuid)
        AND (${input.path ?? null}::text IS NULL OR path=${input.path ?? null})
        AND (${input.mode ?? null}::text IS NULL OR mode=${input.mode ?? null})
        AND (${input.environment ?? null}::text IS NULL OR environment=${input.environment ?? null})
        AND (${input.after ?? null}::uuid IS NULL OR id > ${input.after ?? null}::uuid)
      ORDER BY id LIMIT ${limit + 1}
    `
    return rows.map((item: Record<string, unknown>) => row(item))
  })
}

export async function getConfigValue(
  input: ConfigTenant &
    Pick<ConfigValueWrite, 'path' | 'mode' | 'environment' | 'scope' | 'projectId'>,
): Promise<ConfigValueRecord | null> {
  return tenant(input, async (tx) => {
    const value = await selected(tx, input)
    return value ? row(value) : null
  })
}

async function writtenValue(tx: SQL, spaceId: string, value: Record<string, unknown>) {
  const [counts] = await tx`
    WITH current_key AS (
      SELECT id FROM secret_dek WHERE space_id=${spaceId}::uuid AND retired_at IS NULL
      ORDER BY version DESC LIMIT 1
    )
    SELECT (
      (SELECT count(*) FROM config_secret WHERE space_id=${spaceId}::uuid
        AND dek_id <> (SELECT id FROM current_key))
      + (SELECT count(*) FROM config_value WHERE space_id=${spaceId}::uuid
        AND dek_id <> (SELECT id FROM current_key))
    ) AS behind
  `
  return { ...row(value), behind: Number(counts.behind) }
}

export async function putConfigValue(
  input: ConfigTenant & ConfigValueWrite,
): Promise<ConfigValueRecord & { behind: number }> {
  return tenant(input, async (tx) => {
    if (input.dekId) await lockWritableDataKey(tx, input.spaceId, input.dekId)
    const existing = await selected(tx, input, true)
    if (!existing && input.expectedRowVersion !== null)
      throw new ConfigServiceError(
        'config value is missing; PUT with expectedRowVersion null to create it',
        404,
      )
    if (existing && Number(existing.row_version) !== input.expectedRowVersion)
      throw new ConfigServiceError(
        `config value row version conflict: current rowVersion is ${Number(existing.row_version)}; GET the config value and retry`,
        409,
      )
    if (!existing) {
      const rows = await tx`
        INSERT INTO config_value
          (id,space_id,user_id,project_id,reach_space_ids,path,variable,type,mode,environment,
           plain_value,envelope,dek_id,hint,row_version,updated_at)
        VALUES (${newRecordId()}::uuid,${input.spaceId}::uuid,${userId(input, input.scope)}::uuid,
          ${input.projectId ?? null}::uuid,${input.reachSpaceIds == null ? null : tx.array(input.reachSpaceIds, 'uuid')},
          ${input.path},${input.variable},${input.type},${input.mode},${input.environment},
          ${input.plainValue ?? null},${input.envelope ?? null},${input.dekId ?? null}::uuid,
          ${input.hint ?? null},1,now()) RETURNING *
      `
      return writtenValue(tx, input.spaceId, rows[0] as Record<string, unknown>)
    }
    const rows = await tx`
      UPDATE config_value SET variable=${input.variable},type=${input.type},
        reach_space_ids=${input.reachSpaceIds == null ? null : tx.array(input.reachSpaceIds, 'uuid')},
        plain_value=${input.plainValue ?? null},envelope=${input.envelope ?? null},
        dek_id=${input.dekId ?? null}::uuid,hint=${input.hint ?? null},
        row_version=row_version+1,updated_at=now()
      WHERE id=${String(existing.id)}::uuid RETURNING *
    `
    return writtenValue(tx, input.spaceId, rows[0] as Record<string, unknown>)
  })
}

export async function deleteConfigValue(
  input: ConfigTenant &
    Pick<ConfigValueWrite, 'path' | 'mode' | 'environment' | 'scope' | 'projectId'> & {
      expectedRowVersion: number
    },
): Promise<void> {
  return tenant(input, async (tx) => {
    const existing = await selected(tx, input, true)
    if (!existing)
      throw new ConfigServiceError('config value is missing; list config values and retry', 404)
    if (Number(existing.row_version) !== input.expectedRowVersion)
      throw new ConfigServiceError(
        `config value row version conflict: current rowVersion is ${Number(existing.row_version)}; GET the config value and retry`,
        409,
      )
    await tx`DELETE FROM config_value WHERE id=${String(existing.id)}::uuid`
  })
}
