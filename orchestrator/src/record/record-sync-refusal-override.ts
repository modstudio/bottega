// concern: hosted refusal-override sync
/** Writes one passed refusal into the hosted record. Must not know the local outbox. */

import type { SQL } from 'bun'
import { eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/bun-sql'
import { refusalOverride } from '../../../shared/record/schema-landing.ts'
import { nullableRecordDate, recordDate } from '../../../shared/record-timestamp.ts'
import { OUTBOX_PAYLOAD_CONTRACTS } from './outbox-payload-contracts.ts'
import type { ExistingEvidenceOwned, RequireOwnedUpsert } from './record-evidence-references.ts'
import type { RecordPayload, RecordPrincipal } from './record-sync-contract.ts'
import { bindPrincipal } from './record-sync-principal.ts'
import { type ProjectResolutionCache, projectRecordId } from './record-sync-project-identity.ts'

const nullableString = (value: unknown) => (value == null ? null : String(value))

export function refusalOverrideValues(row: RecordPayload, projectId: string | null) {
  return {
    id: String(row.id),
    spaceId: String(row.spaceId),
    projectId,
    machineId: String(row.machineId),
    code: String(row.code),
    type: String(row.type),
    who: nullableString(row.who),
    sessionId: nullableString(row.sessionId),
    subjectKind: String(row.subjectKind),
    subjectId: String(row.subjectId),
    reason: String(row.reason),
    disposition: String(row.disposition),
    at: recordDate(row.at),
    branch: nullableString(row.branch),
    tip: nullableString(row.tip),
    tree: nullableString(row.tree),
    patchId: nullableString(row.patchId),
    zeroContextPatchId: nullableString(row.zeroContextPatchId),
    pathSet: row.pathSet,
    attribution: nullableString(row.attribution),
    missingLenses: row.missingLenses,
    rulingId: nullableString(row.rulingId),
    spentAt: nullableRecordDate(row.spentAt),
    withheldFields: row.withheldFields,
    createdAt: recordDate(row.createdAt),
    updatedAt: recordDate(row.updatedAt),
  }
}

export const refusalOverrideRecordKind = (
  existingEvidenceOwned: ExistingEvidenceOwned<SQL>,
  requireOwnedUpsert: RequireOwnedUpsert,
) => ({
  ...OUTBOX_PAYLOAD_CONTRACTS.refusal_override,
  push: async (
    postgres: SQL,
    row: RecordPayload,
    principal: RecordPrincipal,
    projectIds?: ProjectResolutionCache,
  ) =>
    postgres.begin(async (tx) => {
      await bindPrincipal(tx, principal)
      const values = refusalOverrideValues(
        row,
        await projectRecordId(tx, row, principal, projectIds),
      )
      const existingOwned = await existingEvidenceOwned(
        tx,
        'refusal_override',
        values.id,
        values.machineId,
        principal,
        { scope: 'machine' },
      )
      const { id: _id, createdAt: _createdAt, ...updates } = values
      const written = await drizzle({ client: tx })
        .insert(refusalOverride)
        .values(values)
        .onConflictDoUpdate({
          target: refusalOverride.id,
          set: updates,
          setWhere: eq(refusalOverride.machineId, values.machineId),
        })
        .returning({ id: refusalOverride.id })
      requireOwnedUpsert(written, 'refusal_override', values.id, existingOwned)
    }),
})
