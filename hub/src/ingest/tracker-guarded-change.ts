import { HOSTED_TASK_TABLE } from '../../../shared/hosted-hub-tables.ts'
import { sameRecordInstant } from '../../../shared/record-timestamp.ts'
import { taskRowHostedChange } from '../outbox-row.ts'
import type { HostedPushChange, HostedTaskUpdateColumn, PushedTask } from '../push-contract.ts'
import { hostedTaskFromTaskRow } from '../task-hosted-row.ts'
import type { TrackerTaskRowPlan } from './tracker-row-plan.ts'

const GUARDED_FIELDS = [
  'title',
  'status',
  'status_category',
  'parent_key',
  'body',
  'assignee',
  'opened_at',
  'retired_reason',
] as const satisfies readonly HostedTaskUpdateColumn[]

const UPDATED_AT_FIELD = 'updated_at' satisfies HostedTaskUpdateColumn

type GuardedField = (typeof GUARDED_FIELDS)[number] | typeof UPDATED_AT_FIELD

type TrackerFieldDecision = { kind: 'whole-row' } | { kind: 'guarded'; fields: GuardedField[] }

function isWholeRowExemption(before: PushedTask, after: PushedTask): boolean {
  return (
    !Object.is(before.key, after.key) ||
    !Object.is(before.project, after.project) ||
    !Object.is(before.project_name, after.project_name)
  )
}

function guardedFields(
  before: PushedTask,
  after: PushedTask,
  source: 'local' | 'hosted',
): GuardedField[] {
  const differs = (field: GuardedField) => {
    if (source === 'local' && field === 'parent_key')
      return (
        !Object.is(before.parent_key, after.parent_key) ||
        !Object.is(before.parent_id, after.parent_id)
      )
    return source === 'hosted' && (field === 'opened_at' || field === 'updated_at')
      ? !sameRecordInstant(before[field], after[field])
      : !Object.is(before[field], after[field])
  }
  const guarded = GUARDED_FIELDS.filter(differs)
  return guarded.length === 0 && differs(UPDATED_AT_FIELD) ? [UPDATED_AT_FIELD] : guarded
}

function trackerFieldDecision(
  before: PushedTask,
  after: PushedTask,
  source: 'local' | 'hosted' = 'local',
): TrackerFieldDecision {
  if (isWholeRowExemption(before, after)) return { kind: 'whole-row' }
  return { kind: 'guarded', fields: guardedFields(before, after, source) }
}

export type GuardedTrackerTaskChange = {
  table: typeof HOSTED_TASK_TABLE
  id: string
  op: 'upsert'
  row: PushedTask
  change_id?: string
} & (
  | {
      fields: GuardedField[]
      from: Partial<Record<GuardedField, unknown>>
      expected_revision?: never
    }
  | { fields?: never; from?: never; expected_revision: 0 }
)

export function isGuardedTrackerTaskChange(
  change: HostedPushChange,
): change is GuardedTrackerTaskChange {
  return (
    change.table === HOSTED_TASK_TABLE &&
    change.op === 'upsert' &&
    (change.from !== undefined || change.expected_revision === 0)
  )
}

export function trackerGuardedChange(plan: TrackerTaskRowPlan): HostedPushChange {
  const after = hostedTaskFromTaskRow(plan.row, plan.row.record_id)
  if (!plan.stored)
    return {
      table: HOSTED_TASK_TABLE,
      id: plan.row.record_id,
      op: 'upsert',
      row: after,
      expected_revision: 0,
    }
  const before = hostedTaskFromTaskRow(plan.stored, plan.row.record_id)
  const decision = trackerFieldDecision(before, after)
  if (decision.kind === 'whole-row') return taskRowHostedChange(plan.row)

  return {
    table: HOSTED_TASK_TABLE,
    id: plan.row.record_id,
    op: 'upsert',
    row: after,
    fields: decision.fields,
    from: Object.fromEntries(decision.fields.map((field) => [field, before[field]])) as Partial<
      Record<GuardedField, unknown>
    >,
  }
}

export function trackerChangeFromHosted(
  change: GuardedTrackerTaskChange,
  current: PushedTask,
  plan: TrackerTaskRowPlan,
): HostedPushChange {
  if (change.expected_revision === 0) {
    return trackerChangeAgainstHosted(current, plan)
  }
  return {
    ...change,
    from: Object.fromEntries(change.fields.map((field) => [field, current[field]])) as Partial<
      Record<GuardedField, unknown>
    >,
  }
}

export function trackerChangeAgainstHosted(
  current: PushedTask,
  plan: TrackerTaskRowPlan,
): HostedPushChange {
  const after = hostedTaskFromTaskRow(plan.row, plan.row.record_id)
  const decision = trackerFieldDecision(current, after, 'hosted')
  if (decision.kind === 'whole-row') return taskRowHostedChange(plan.row)
  const fields = plan.stored
    ? guardedFields(hostedTaskFromTaskRow(plan.stored, plan.row.record_id), after, 'local')
    : decision.fields
  return {
    table: HOSTED_TASK_TABLE,
    id: plan.row.record_id,
    op: 'upsert',
    row: after,
    fields,
    from: Object.fromEntries(fields.map((field) => [field, current[field]])) as Partial<
      Record<GuardedField, unknown>
    >,
  }
}
