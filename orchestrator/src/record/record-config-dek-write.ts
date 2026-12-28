// concern: record-config-data-key-write
/** Serializes new secret references with retirement in the enclosing write transaction. */
import type { SQL } from 'bun'
import { ConfigServiceError } from './record-config-error.ts'

export async function lockWritableDataKey(tx: SQL, spaceId: string, dekId: string) {
  const rows = await tx`
    SELECT id FROM secret_dek
    WHERE space_id=${spaceId}::uuid AND id=${dekId}::uuid AND retired_at IS NULL
    FOR KEY SHARE
  `
  if (!rows[0])
    throw new ConfigServiceError(
      'data key is absent or retired; GET /v1/config/data-keys/current or POST /v1/config/data-keys',
      422,
    )
}
