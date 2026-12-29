// concern: record-config-data-key-write
/**
 * A write that references a data key calls lockWritableDataKey first in its transaction
 * because record_retire_data_key counts references under the conflicting lock.
 */
import type { SQL } from 'bun'
import { DATA_KEY_ABSENT_OR_RETIRED } from '../../../shared/config-store.ts'
import { ConfigServiceError } from './record-config-error.ts'

export async function lockWritableDataKey(tx: SQL, spaceId: string, dekId: string) {
  const rows = await tx`
    SELECT version FROM secret_dek
    WHERE space_id=${spaceId}::uuid AND id=${dekId}::uuid AND retired_at IS NULL
    FOR KEY SHARE
  `
  if (!rows[0])
    throw new ConfigServiceError(
      `${DATA_KEY_ABSENT_OR_RETIRED}; GET /v1/config/data-keys/current or POST /v1/config/data-keys`,
      422,
    )
  return Number(rows[0].version)
}

export async function currentWritableDataKey(tx: SQL, spaceId: string) {
  const [key] = await tx`
    SELECT * FROM secret_dek
    WHERE space_id=${spaceId}::uuid AND retired_at IS NULL
    ORDER BY version DESC LIMIT 1
  `
  return key as Record<string, unknown> | undefined
}

export async function assertSecretWritePreconditions(
  tx: SQL,
  spaceId: string,
  existing: Record<string, unknown> | undefined,
  expectedRowId: string | undefined,
  keyVersion: number | null,
) {
  if (expectedRowId !== undefined && existing?.id !== expectedRowId)
    throw new ConfigServiceError(
      'config row was replaced or removed; GET the current row and retry',
      409,
    )
  if (keyVersion === null || existing?.dek_id == null) return
  const [key] = await tx`
    SELECT version FROM secret_dek WHERE space_id=${spaceId}::uuid AND id=${String(existing.dek_id)}::uuid
  `
  if (Number(key?.version) > keyVersion)
    throw new ConfigServiceError(
      'config row uses a newer data key; GET the current data key and retry',
      409,
    )
}

export async function countVisibleRowsBehind(
  tx: SQL,
  spaceId: string,
  previousDekId: unknown,
  savedDekId: string | null,
) {
  const current = await currentWritableDataKey(tx, spaceId)
  if (!current) return 0
  const currentId = String(current.id)
  const [counts] = await tx`
    SELECT (
      (SELECT count(*) FROM config_secret WHERE space_id=${spaceId}::uuid AND dek_id <> ${currentId}::uuid)
      + (SELECT count(*) FROM config_value WHERE space_id=${spaceId}::uuid AND dek_id <> ${currentId}::uuid)
    ) AS behind
  `
  const savedWasBehind =
    previousDekId != null &&
    previousDekId !== currentId &&
    (savedDekId === null || savedDekId === currentId)
  return Number(counts.behind) + Number(savedWasBehind)
}
