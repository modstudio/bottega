import type { Database } from 'bun:sqlite'
import type { TrackerSource, TrackerTask } from '../../../shared/trackers.ts'
import { HostedChangeStageError, sendHostedChangesWithOutcomes } from '../hosted-change-sender.ts'
import { isHostedRevisionConflictRefusal } from '../hosted-refusal.ts'
import { statusEventRowHostedChange, taskRowHostedChange } from '../outbox-row.ts'
import { hostedGetTask, isMissingHostedTask } from '../task-client.ts'
import { collectorTaskShouldQueue } from '../task-hosted-row.ts'
import type { TaskRow } from '../task-row.ts'
import {
  type HostedTaskWriteOptions,
  hostedTaskChangeSendOptions,
} from '../task-write-destination.ts'
import {
  type GuardedTrackerTaskChange,
  isGuardedTrackerTaskChange,
  trackerChangeFromHosted,
  trackerGuardedChange,
} from './tracker-guarded-change.ts'
import {
  retireTrackerRowPlan,
  type TrackerTaskRowPlan,
  trackerOutOfScopeReason,
  trackerTaskFromRow,
} from './tracker-row-plan.ts'

type HostedPlanResult = { accepted: TrackerTaskRowPlan[]; rejected: string[] }
type TrackerHostedChange = ReturnType<typeof trackerGuardedChange>

function trackerRetryTarget(
  changes: TrackerHostedChange[],
  plans: TrackerTaskRowPlan[],
  id: string,
  retried: Set<string>,
) {
  const index = changes.findIndex(
    (change) => change.id === id && isGuardedTrackerTaskChange(change),
  )
  const plan = plans.find((candidate) => candidate.row.record_id === id)
  if (index < 0 || !plan || retried.has(id)) return null
  return { index, change: changes[index] as GuardedTrackerTaskChange, plan }
}

async function retryTrackerTaskChange(
  change: GuardedTrackerTaskChange,
  plan: TrackerTaskRowPlan,
  sendOptions: ReturnType<typeof hostedTaskChangeSendOptions>,
): Promise<TrackerHostedChange> {
  try {
    const current = await hostedGetTask(change.id, sendOptions)
    return trackerChangeFromHosted(change, current.task, plan)
  } catch (error) {
    if (!isMissingHostedTask(error)) throw error
    return taskRowHostedChange(plan.row)
  }
}

async function sendTrackerTaskStage(
  changed: TrackerTaskRowPlan[],
  sendOptions: ReturnType<typeof hostedTaskChangeSendOptions>,
  options?: HostedTaskWriteOptions,
) {
  const taskChanges = changed.map(trackerGuardedChange)
  const retried = new Set<string>()
  while (true) {
    try {
      const [outcomes] = await sendHostedChangesWithOutcomes([taskChanges], sendOptions)
      return outcomes!
    } catch (error) {
      const conflict = error instanceof HostedChangeStageError ? error.cause : error
      if (!isHostedRevisionConflictRefusal(conflict)) throw error
      const plan = changed.find((candidate) => candidate.row.record_id === conflict.id)
      const target = trackerRetryTarget(taskChanges, changed, conflict.id, retried)
      if (!target) {
        const key = plan?.row.key ?? conflict.id
        const remedy = hostedTaskChangeSendOptions(
          key,
          changed[0]!.row.project,
          options,
        ).conflictRemedy
        throw new Error(
          `task ${key} (${conflict.id}) changed on the hosted record while it was being collected; refresh with \`${remedy}\` and retry`,
        )
      }
      taskChanges[target.index] = await retryTrackerTaskChange(
        target.change,
        target.plan,
        sendOptions,
      )
      retried.add(conflict.id)
    }
  }
}

export async function sendTrackerPlans(
  plans: TrackerTaskRowPlan[],
  options?: HostedTaskWriteOptions,
): Promise<HostedPlanResult> {
  const projects = [...new Set(plans.map((plan) => plan.row.project))]
  if (projects.length > 1)
    throw new Error(
      `tracker plan batch spans more than one project: ${projects[0]} and ${projects[1]}`,
    )
  const changed = plans.filter(
    (plan) =>
      plan.stored?.source !== 'local' && collectorTaskShouldQueue('mcp', plan.row, plan.changed),
  )
  if (!changed.length) return { accepted: plans, rejected: [] }
  const sendOptions = hostedTaskChangeSendOptions(
    changed[0]!.row.key,
    changed[0]!.row.project,
    options,
  )
  const taskOutcomes = await sendTrackerTaskStage(changed, sendOptions, options)
  const acceptedTaskIds = new Set(
    taskOutcomes.filter((outcome) => outcome.status !== 'rejected').map((outcome) => outcome.id),
  )
  const events = changed.filter(
    (plan) => acceptedTaskIds.has(plan.row.record_id) && plan.event !== null,
  )
  const acceptedEventIds = new Set<string>()
  const rejected = taskOutcomes
    .filter((outcome) => outcome.status === 'rejected')
    .map((outcome) => `${outcome.id}: ${outcome.reason}`)
  if (events.length) {
    const [eventOutcomes] = await sendHostedChangesWithOutcomes(
      [events.map((plan) => statusEventRowHostedChange(plan.event!))],
      sendOptions,
    )
    for (const outcome of eventOutcomes!) {
      if (outcome.status === 'rejected') rejected.push(`${outcome.id}: ${outcome.reason}`)
      else acceptedEventIds.add(outcome.id)
    }
  }
  const accepted = plans.filter(
    (plan) =>
      !changed.includes(plan) ||
      (acceptedTaskIds.has(plan.row.record_id) &&
        (!plan.event || acceptedEventIds.has(plan.event.record_id))),
  )
  return { accepted, rejected }
}

type CollectorPorts = {
  conn: Database
  planTask(task: TrackerTask): TrackerTaskRowPlan
  applyPlans(plans: TrackerTaskRowPlan[]): void
  inScope(key: string): boolean
  prefix(key: string): string
}

function changedObservation(plan: TrackerTaskRowPlan, at: string) {
  return {
    task: plan.task,
    observation: {
      at,
      taskRecordId: plan.stored?.source === 'local' ? null : plan.row.record_id,
      taskKey: plan.row.key,
      event: plan.event
        ? {
            recordId: plan.event.record_id,
            fromCategory: plan.event.from_status!,
            toCategory: plan.event.to_status,
          }
        : null,
      times: {
        openedAt: plan.row.opened_at,
        closedAt: plan.row.closed_at,
        firstSeen: plan.row.first_seen,
        lastSeen: plan.row.last_seen,
        updatedAt: plan.row.updated_at ?? at,
      },
      changed: plan.changed,
      ambiguousParentKeys: plan.ambiguousParentKeys,
      priorCategory: plan.stored?.status_category ?? null,
    },
  }
}

function deletionPlans(project: string, keys: Iterable<string>, at: string, ports: CollectorPorts) {
  const plans: TrackerTaskRowPlan[] = []
  for (const key of new Set(keys)) {
    if (!ports.inScope(key)) continue
    const row = ports.conn
      .query<TaskRow, [string, string]>(
        `SELECT * FROM task WHERE project=? AND key=? AND source='mcp'`,
      )
      .get(project, key)
    if (!row || row.status_category === 'dropped') continue
    const plan = ports.planTask({
      ...trackerTaskFromRow(row),
      status: 'deleted',
      category: 'dropped',
      updatedAt: at,
    })
    plan.row.opened_at = row.opened_at
    plan.row.closed_at = row.closed_at ?? at
    plans.push(plan)
  }
  return plans
}

function retirementPlans(
  source: TrackerSource,
  prefixes: readonly string[],
  at: string,
  ports: CollectorPorts,
) {
  if (!prefixes.length) return []
  const plans: TrackerTaskRowPlan[] = []
  const rows = ports.conn
    .query<TaskRow, [string]>(
      `SELECT * FROM task WHERE project=? AND source='mcp' AND retired_reason IS NULL`,
    )
    .all(source.project)
  for (const row of rows) {
    if (ports.inScope(row.key)) continue
    const reason = trackerOutOfScopeReason(source.project, row.key, prefixes, ports.prefix)
    const retired = retireTrackerRowPlan(row, at, reason)
    plans.push({
      task: trackerTaskFromRow(retired.row),
      stored: row,
      row: retired.row,
      changed: retired.changed,
      event: null,
      ambiguousParentKeys: [],
    })
  }
  return plans
}

export async function applyHostedCollectorPass(input: {
  source: TrackerSource
  tasks: Iterable<TrackerTask>
  deletedKeys: Iterable<string>
  backfillTasks: TrackerTask[]
  prefixes: readonly string[]
  at: string
  options?: HostedTaskWriteOptions
  ports: CollectorPorts
}) {
  const regular = [...input.tasks]
    .filter((task) => input.ports.inScope(task.key))
    .map(input.ports.planTask)
  const deleted = deletionPlans(input.source.project, input.deletedKeys, input.at, input.ports)
  const retired = retirementPlans(input.source, input.prefixes, input.at, input.ports)
  const backfill = input.backfillTasks.map(input.ports.planTask)
  const plans = [...regular, ...deleted, ...retired, ...backfill]
  const sent = await sendTrackerPlans(plans, input.options)
  input.ports.applyPlans(sent.accepted)
  const accepted = new Set(sent.accepted)
  const acceptedRegular = regular.filter((plan) => accepted.has(plan))
  const acceptedDeleted = deleted.filter((plan) => accepted.has(plan))
  const acceptedRetired = retired.filter((plan) => accepted.has(plan))
  const acceptedBackfill = backfill.filter((plan) => accepted.has(plan))
  return {
    observations: acceptedRegular.map((plan) => changedObservation(plan, input.at)),
    retired: acceptedRetired.length,
    deletions: {
      dropped: acceptedDeleted.length,
      activity: acceptedDeleted.length > 0,
      changed: acceptedDeleted.filter((plan) => plan.event).length,
    },
    backfill: {
      filled: acceptedBackfill.length,
      activity: acceptedBackfill.some((plan) => plan.changed),
      ambiguousParentKeys: acceptedBackfill.flatMap((plan) => plan.ambiguousParentKeys),
    },
    rejected: sent.rejected,
  }
}
