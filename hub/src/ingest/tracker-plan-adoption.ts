import type { Database } from 'bun:sqlite'
import { db } from '../db.ts'
import { adoptTaskIdOn } from '../task-adoption.ts'
import type { TrackerTaskRowPlan } from './tracker-row-plan.ts'

export function planAdoptionRefusal(plan: TrackerTaskRowPlan, id: string): string | null {
  const { project, key } = plan.stored ?? plan.row
  const result = adoptTaskIdOn(db(), { table: 'task', project, key, id }, 'check')
  return result.kind === 'refused' ? result.reason : null
}

export function adoptTrackerPlansOn(
  conn: Database,
  plans: TrackerTaskRowPlan[],
  reject: (plan: TrackerTaskRowPlan, reason: string) => void,
): TrackerTaskRowPlan[] {
  const refusedIds = new Map<string, string>()
  const accepted = plans.filter((plan) => {
    const stored = plan.stored
    if (stored?.source === 'local') return false
    if (!stored || stored.record_id === plan.row.record_id) return true
    const result = adoptTaskIdOn(conn, {
      table: 'task',
      project: stored.project,
      key: stored.key,
      id: plan.row.record_id,
    })
    if (result.kind !== 'refused') return true
    refusedIds.set(plan.row.record_id, stored.record_id)
    reject(plan, result.reason)
    return false
  })
  for (const plan of accepted) {
    const parent = plan.row.parent_record_id
    if (parent) plan.row.parent_record_id = refusedIds.get(parent) ?? parent
  }
  return accepted
}
