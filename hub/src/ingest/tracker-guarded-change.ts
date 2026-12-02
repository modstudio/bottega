import { taskRowHostedChange } from '../outbox-row.ts'
import { HOSTED_TASK_TABLE, type HostedPushChange, type PushedTask } from '../push-contract.ts'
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
] as const satisfies readonly (keyof PushedTask)[]

type GuardedField = (typeof GUARDED_FIELDS)[number] | 'updated_at'

type TrackerFieldDecision = { kind: 'whole-row' } | { kind: 'guarded'; fields: GuardedField[] }

function trackerFieldDecision(before: PushedTask, after: PushedTask): TrackerFieldDecision {
  const differing = (Object.keys(after) as Array<keyof PushedTask>).filter(
    (field) => !Object.is(before[field], after[field]),
  )
  const guarded = GUARDED_FIELDS.filter((field) => differing.includes(field))
  const fields: GuardedField[] =
    guarded.length === 0 && differing.includes('updated_at') ? ['updated_at'] : guarded
  const changesStatus = fields.includes('status') || fields.includes('status_category')
  const allowed = new Set<keyof PushedTask>([...fields, 'updated_at', 'last_seen'])
  if (changesStatus) allowed.add('closed_at')
  return differing.some((field) => !allowed.has(field))
    ? { kind: 'whole-row' }
    : { kind: 'guarded', fields }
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
  if (decision.kind === 'whole-row' || decision.fields.length === 0)
    return taskRowHostedChange(plan.row)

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
    const decision = trackerFieldDecision(current, change.row)
    if (decision.kind === 'whole-row') return taskRowHostedChange(plan.row)
    return {
      table: HOSTED_TASK_TABLE,
      id: change.id,
      op: 'upsert',
      row: change.row,
      fields: decision.fields,
      from: Object.fromEntries(decision.fields.map((field) => [field, current[field]])) as Partial<
        Record<GuardedField, unknown>
      >,
    }
  }
  return {
    ...change,
    from: Object.fromEntries(change.fields.map((field) => [field, current[field]])) as Partial<
      Record<GuardedField, unknown>
    >,
  }
}
