// concern: record-sync
/** Describes hosted evidence parents without depending on either record store. */
import type { RecordPayload as Payload } from './record-sync-contract.ts'

export type MachineEvidenceTable =
  | 'run'
  | 'question'
  | 'review'
  | 'review_lens'
  | 'review_finding'
  | 'review_read'
  | 'review_funnel_decision'
  | 'landing'
  | 'refusal_override'
  | 'landing_review_carry'
  | 'landing_triage_snapshot'
  | 'pull_request_ci'
  | 'contention'
  | 'test_flake'
  | 'branch_disposal'
  | 'brief_injection'
  | 'context_review'
  | 'hook_emission'

export type SpacePrincipalEvidenceTable = 'task_flow' | 'task_flow_stage'
export type EvidenceTable = MachineEvidenceTable | SpacePrincipalEvidenceTable

export type EvidenceOwnership =
  | { scope: 'machine'; table: MachineEvidenceTable }
  | { scope: 'space-principal'; table: SpacePrincipalEvidenceTable }

export function evidenceOwnership(table: EvidenceTable): EvidenceOwnership {
  switch (table) {
    case 'task_flow':
    case 'task_flow_stage':
      return { scope: 'space-principal', table }
    default:
      return { scope: 'machine', table }
  }
}

export type ExistingEvidenceOwned<Transaction> = {
  (
    tx: Transaction,
    table: MachineEvidenceTable,
    id: string,
    machineId: string,
    principal: { userId: string; spaceId: string },
    ownership: { scope: 'machine' },
  ): Promise<boolean>
  (
    tx: Transaction,
    table: SpacePrincipalEvidenceTable,
    id: string,
    machineId: string,
    principal: { userId: string; spaceId: string },
    ownership: { scope: 'space-principal' },
  ): Promise<boolean>
}

export type RequireOwnedUpsert = (
  rows: readonly unknown[],
  kind: string,
  id: string,
  existingOwned?: boolean,
) => void

export type EvidenceReference = {
  table: EvidenceTable
  id: string
  kind: string
}

export const CONTENDED_RUN_REFERENCE = 'contended run'

export function evidenceReferences(kind: string, row: Payload): EvidenceReference[] {
  const reference = (
    table: EvidenceTable,
    id: unknown,
    label: string = table,
  ): EvidenceReference[] =>
    id == null || String(id) === '' ? [] : [{ table, id: String(id), kind: label }]
  switch (kind) {
    case 'run':
      return [
        ...reference('run', row.retryOf, 'retry run'),
        ...reference('run', row.parentRunId, 'parent run'),
      ]
    case 'score':
      return reference('run', row.id, 'scored run')
    case 'question':
      return reference('run', row.runId, 'question run')
    case 'review_lens':
      return [
        ...reference('review', row.reviewId, 'lens review'),
        ...reference('run', row.runId, 'lens run'),
      ]
    case 'review_finding':
      return [
        ...reference('review', row.reviewId, 'finding review'),
        ...reference('review_lens', row.reviewLensId, 'finding lens'),
      ]
    case 'landing':
      return reference('landing', row.causingLandingId, 'causing landing')
    case 'landing_review_carry':
      return reference('review', row.reviewId, 'carried review')
    case 'landing_triage_snapshot':
      return [
        ...(Array.isArray(row.reviewIds)
          ? row.reviewIds.flatMap((id) => reference('review', id, 'triage review'))
          : []),
        ...reference('review_read', row.readId, 'triage read'),
        ...reference('refusal_override', row.overrideId, 'triage override'),
      ]
    case 'contention':
      return [
        ...reference('run', row.runId, CONTENDED_RUN_REFERENCE),
        ...reference('landing', row.landingId, 'contended landing'),
      ]
    case 'task_flow_stage':
      return reference('task_flow', row.flowRecordId, 'stage flow')
    default:
      return []
  }
}
