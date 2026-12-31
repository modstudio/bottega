// concern: lifecycle row serialization
/** Serializes lifecycle database rows for the record client contract. */
import type {
  LifecycleAttemptRecord,
  LifecycleChangeRecord,
  LifecycleClaimRecord,
  LifecycleFlowPosition,
  LifecycleResourceRecord,
} from '../../../shared/lifecycle-contract.ts'
import type { LifecycleStage, LifecycleStageStatus } from '../../../shared/lifecycle-stages.ts'
import { recordIso } from '../../../shared/record-timestamp.ts'

export const jsonColumn = (value: unknown, sqlite: boolean) =>
  sqlite && typeof value === 'string' ? JSON.parse(value) : value
const nullableIso = (value: unknown) => (value == null ? null : recordIso(value))
export const changeRow = (value: Record<string, unknown>): LifecycleChangeRecord => ({
  id: String(value.id),
  projectId: String(value.project_id),
  taskKey: value.task_key == null ? null : String(value.task_key),
  number: value.number == null ? null : Number(value.number),
  kind: (value.kind ?? null) as LifecycleChangeRecord['kind'],
  currentAt: nullableIso(value.current_at),
  attempt: Number(value.attempt),
  mode: String(value.mode),
  currentStage:
    value.current_stage == null ? null : (String(value.current_stage) as LifecycleStage),
  outcome:
    value.outcome == null ? null : (String(value.outcome) as LifecycleChangeRecord['outcome']),
  ownerSession: value.owner_session == null ? null : String(value.owner_session),
  ownerMachine: value.owner_machine == null ? null : String(value.owner_machine),
  leaseUntil: nullableIso(value.lease_until),
  epoch: Number(value.epoch),
  createdAt: recordIso(value.created_at),
  updatedAt: recordIso(value.updated_at),
})

export const flowChangeRow = (
  value: Record<string, unknown>,
  sqlite: boolean,
): LifecycleFlowPosition['change'] => ({
  ...changeRow(value),
  workflowVersionId: value.workflow_version_id as string | null,
  catalogueVersionId: value.catalogue_version_id as string | null,
  arguments: jsonColumn(value.arguments ?? null, sqlite),
  stepPlan: jsonColumn(value.step_plan ?? null, sqlite),
})

export const attemptRow = (
  value: Record<string, unknown>,
  sqlite = false,
): LifecycleAttemptRecord => ({
  id: String(value.id),
  changeId: String(value.change_id),
  stage: String(value.stage) as LifecycleStage,
  step: value.step == null ? null : String(value.step),
  attempt: Number(value.attempt),
  status: String(value.status) as LifecycleStageStatus,
  epoch: Number(value.epoch),
  outputs: jsonColumn(value.outputs, sqlite),
  error: value.error == null ? null : String(value.error),
  remedy: value.remedy == null ? null : String(value.remedy),
  idempotencyKey: value.idempotency_key == null ? null : String(value.idempotency_key),
  waitName: value.wait_name == null ? null : String(value.wait_name),
  waitPayload: jsonColumn(value.wait_payload ?? null, sqlite),
  startedAt: nullableIso(value.started_at),
  endedAt: nullableIso(value.ended_at),
  createdAt: recordIso(value.created_at),
  updatedAt: recordIso(value.updated_at),
})

export const resourceRow = (
  value: Record<string, unknown>,
  sqlite = false,
): LifecycleResourceRecord => ({
  id: String(value.id),
  changeId: String(value.change_id),
  parentId: value.parent_id == null ? null : String(value.parent_id),
  name: value.name == null ? null : String(value.name),
  machine: String(value.machine),
  kind: String(value.kind) as LifecycleResourceRecord['kind'],
  path: value.path == null ? null : String(value.path),
  branch: value.branch == null ? null : String(value.branch),
  desired: String(value.desired) as LifecycleResourceRecord['desired'],
  observed: String(value.observed) as LifecycleResourceRecord['observed'],
  observedAt: nullableIso(value.observed_at),
  epoch: Number(value.epoch),
  undo: jsonColumn(value.undo ?? null, sqlite),
  createdAt: recordIso(value.created_at),
  updatedAt: recordIso(value.updated_at),
})

export const claimRow = (value: Record<string, unknown>): LifecycleClaimRecord => ({
  id: String(value.id),
  resourceId: String(value.resource_id),
  holderKind: String(value.holder_kind) as LifecycleClaimRecord['holderKind'],
  holderId: String(value.holder_id),
  machine: String(value.machine),
  liveUntil: nullableIso(value.live_until),
  createdAt: recordIso(value.created_at),
  clearedAt: nullableIso(value.cleared_at),
})
