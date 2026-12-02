import { taskRowHostedChange } from '../outbox-row.ts'
import { HOSTED_TASK_TABLE, type HostedPushChange, type PushedTask } from '../push-contract.ts'
import { hostedTaskFromTaskRow } from '../task-hosted-row.ts'
import type { TrackerTaskRowPlan } from './tracker-row-plan.ts'

const CONTENT_FIELDS = [
  'title',
  'status',
  'status_category',
  'parent_key',
  'body',
  'assignee',
] as const satisfies readonly (keyof PushedTask)[]

type ContentField = (typeof CONTENT_FIELDS)[number]

export type GuardedTrackerTaskChange = {
  table: typeof HOSTED_TASK_TABLE
  id: string
  op: 'upsert'
  row: PushedTask
  fields: ContentField[]
  from: Partial<Record<ContentField, unknown>>
  change_id?: string
  expected_revision?: number | string
}

export function isGuardedTrackerTaskChange(
  change: HostedPushChange,
): change is GuardedTrackerTaskChange {
  return (
    change.table === HOSTED_TASK_TABLE &&
    change.op === 'upsert' &&
    Array.isArray(change.fields) &&
    change.fields.length > 0 &&
    change.from !== undefined
  )
}

export function trackerGuardedChange(plan: TrackerTaskRowPlan): HostedPushChange {
  if (!plan.stored) return taskRowHostedChange(plan.row)
  const before = hostedTaskFromTaskRow(plan.stored, plan.row.record_id)
  const after = hostedTaskFromTaskRow(plan.row, plan.row.record_id)
  const differing = (Object.keys(after) as Array<keyof PushedTask>).filter(
    (field) => !Object.is(before[field], after[field]),
  )
  const fields = CONTENT_FIELDS.filter((field) => differing.includes(field))
  if (!fields.length) return taskRowHostedChange(plan.row)

  const changesStatus = fields.includes('status') || fields.includes('status_category')
  const allowed = new Set<keyof PushedTask>([...fields, 'updated_at', 'last_seen'])
  if (changesStatus) allowed.add('closed_at')
  if (differing.some((field) => !allowed.has(field))) return taskRowHostedChange(plan.row)

  return {
    table: HOSTED_TASK_TABLE,
    id: plan.row.record_id,
    op: 'upsert',
    row: after,
    fields,
    from: Object.fromEntries(fields.map((field) => [field, before[field]])) as Partial<
      Record<ContentField, unknown>
    >,
  }
}

export function trackerChangeFromHosted(
  change: GuardedTrackerTaskChange,
  current: PushedTask,
): GuardedTrackerTaskChange {
  return {
    ...change,
    from: Object.fromEntries(
      change.fields.map((field: ContentField) => [field, current[field]]),
    ) as Partial<Record<ContentField, unknown>>,
  }
}
