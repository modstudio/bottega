// concern: local lifecycle identity
/** Declares local lifecycle labels, counters and external identifiers. */
import type { ManifestColumn } from './identity-inventory.ts'

const localColumns = (reason: string, columns: string[]): ManifestColumn[] =>
  columns.map((column) => ({ store: 'orchestrator', column, reason }))

export const LIFECYCLE_IDENTITY = {
  values: [
    ...localColumns('caller-provided stage attempt idempotency value', [
      'lifecycle_stage_attempt.idempotency_key',
    ]),
    ...localColumns('project-local flow display number', ['lifecycle_change.number']),
    ...localColumns('lifecycle round or stage attempt ordinal', [
      'lifecycle_change.attempt',
      'lifecycle_stage_attempt.attempt',
    ]),
    ...localColumns('lifecycle lease fencing counter', [
      'lifecycle_change.epoch',
      'lifecycle_stage_attempt.epoch',
      'lifecycle_resource.epoch',
    ]),
  ],
  externalIdentifiers: [
    ...localColumns('identifier issued by the project task tracker', [
      'branch_disposal.task_key',
      'lifecycle_change.task_key',
      'review_funnel_decision.task_key',
    ]),
    ...localColumns('identifier issued by the harness session system', [
      'lifecycle_change.owner_session',
    ]),
    ...localColumns('identifier issued by the subsystem selected by holder_kind', [
      'lifecycle_claim.holder_id',
    ]),
  ],
}
