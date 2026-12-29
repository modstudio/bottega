// concern: hosted config data-key rotation policy

import type { DataKey } from '../../../shared/config-client.ts'

export function shouldRotateAfterRevocation(
  current: DataKey,
  revocations: readonly { revokedAt: string | null }[],
): boolean {
  return revocations.some(
    ({ revokedAt }) =>
      revokedAt !== null && new Date(revokedAt).getTime() > new Date(current.createdAt).getTime(),
  )
}

export function olderDataKeyIds(current: DataKey, keys: readonly DataKey[]) {
  return keys
    .filter((key) => key.version < current.version)
    .map((key) => key.id)
    .sort()
}

export function rowsBehind<Row extends { dekId: string | null }>(
  rows: readonly Row[],
  currentId: string,
) {
  return rows.filter((row) => row.dekId !== null && row.dekId !== currentId)
}
