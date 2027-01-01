import type { Database } from 'bun:sqlite'
import type { TrackerSource, TrackerTask } from '../../../shared/trackers.ts'
import { db } from '../db.ts'
import { HostedChangeStageError, sendHostedChangesWithOutcomes } from '../hosted-change-sender.ts'
import { isHostedRevisionConflictRefusal } from '../hosted-refusal.ts'
import { statusEventRowHostedChange, taskRowHostedChange } from '../outbox-row.ts'
import { adoptTaskIdOn } from '../task-adoption.ts'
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
  trackerChangeAgainstHosted,
  trackerChangeFromHosted,
  trackerGuardedChange,
} from './tracker-guarded-change.ts'
import {
  rebindTrackerTaskRowPlan,
  retireTrackerRowPlan,
  type TrackerTaskRowPlan,
  trackerOutOfScopeReason,
  trackerTaskFromRow,
} from './tracker-row-plan.ts'

type TrackerPlanRejection = { id: string; reason: string }
type TrackerRejectedOutcome = TrackerPlanRejection & { status: 'rejected' }
type DeferredTrackerPlan = TrackerPlanRejection & { key: string }
type HostedPlanResult = {
  accepted: TrackerTaskRowPlan[]
  rejected: TrackerPlanRejection[]
  deferred?: DeferredTrackerPlan[]
}
type TrackerHostedChange = ReturnType<typeof trackerGuardedChange>
type AdoptionRefusal = (plan: TrackerTaskRowPlan, id: string) => string | null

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

function rebindPlan(plan: TrackerTaskRowPlan, id: string) {
  Object.assign(plan, rebindTrackerTaskRowPlan(plan, id))
}

function trackerRetryTarget(
  changes: TrackerHostedChange[],
  plans: TrackerTaskRowPlan[],
  id: string,
) {
  const index = changes.findIndex(
    (change) => change.id === id && isGuardedTrackerTaskChange(change),
  )
  const plan = plans.find((candidate) => candidate.row.record_id === id)
  if (index < 0 || !plan) return null
  return { index, change: changes[index] as GuardedTrackerTaskChange, plan }
}

async function hostedTaskByPlanKey(
  plan: TrackerTaskRowPlan,
  sendOptions: ReturnType<typeof hostedTaskChangeSendOptions>,
) {
  const keys = [plan.stored?.key, plan.row.key].filter(
    (key, index, all): key is string => typeof key === 'string' && all.indexOf(key) === index,
  )
  for (const key of keys) {
    try {
      return (await hostedGetTask(key, sendOptions)).task
    } catch (error) {
      if (!isMissingHostedTask(error)) throw error
    }
  }
  return null
}

function hostedTaskAdoptionRefusal(
  plan: TrackerTaskRowPlan,
  current: Awaited<ReturnType<typeof hostedGetTask>>['task'],
  sendOptions: ReturnType<typeof hostedTaskChangeSendOptions>,
) {
  const hostedProject = current.project_name ?? current.project
  if (hostedProject === plan.row.project && current.source === 'mcp') return null
  const why =
    hostedProject !== plan.row.project
      ? `the hosted task belongs to project ${hostedProject}`
      : `the hosted task has local source`
  return `task ${current.key} has local id ${plan.row.record_id} and hosted id ${current.id}; cannot adopt because ${why}; refresh with \`${sendOptions.conflictRemedy}\` and retry`
}

async function retryAbsentTrackerTaskChange(
  plan: TrackerTaskRowPlan,
  sendOptions: ReturnType<typeof hostedTaskChangeSendOptions>,
  adoptionRefusal: AdoptionRefusal,
): Promise<{ change?: TrackerHostedChange; rejection?: TrackerPlanRejection }> {
  const current = await hostedTaskByPlanKey(plan, sendOptions)
  if (!current) return { change: { ...taskRowHostedChange(plan.row), expected_revision: 0 } }
  const refusal = hostedTaskAdoptionRefusal(plan, current, sendOptions)
  if (refusal) return { rejection: { id: plan.row.record_id, reason: refusal } }
  const reason = adoptionRefusal(plan, current.id)
  if (reason) return { rejection: { id: plan.row.record_id, reason } }
  rebindPlan(plan, current.id)
  return { change: trackerChangeAgainstHosted(current, plan) }
}

async function retryTrackerTaskChange(
  change: GuardedTrackerTaskChange,
  plan: TrackerTaskRowPlan,
  conflictCurrentRevision: string | null,
  sendOptions: ReturnType<typeof hostedTaskChangeSendOptions>,
  adoptionRefusal: AdoptionRefusal,
): Promise<{ change?: TrackerHostedChange; rejection?: TrackerPlanRejection }> {
  if (conflictCurrentRevision === null)
    return retryAbsentTrackerTaskChange(plan, sendOptions, adoptionRefusal)
  try {
    const current = await hostedGetTask(change.id, sendOptions)
    return { change: trackerChangeFromHosted(change, current.task, plan) }
  } catch (error) {
    if (!isMissingHostedTask(error)) throw error
    return { change: taskRowHostedChange(plan.row) }
  }
}

async function applyTrackerConflictRetry(input: {
  error: unknown
  changed: TrackerTaskRowPlan[]
  taskChanges: TrackerHostedChange[]
  retried: Set<TrackerTaskRowPlan>
  rejected: TrackerRejectedOutcome[]
  deferred: DeferredTrackerPlan[]
  sendOptions: ReturnType<typeof hostedTaskChangeSendOptions>
  options?: HostedTaskWriteOptions
  adoptionRefusal: AdoptionRefusal
}) {
  const conflict = input.error instanceof HostedChangeStageError ? input.error.cause : input.error
  if (!isHostedRevisionConflictRefusal(conflict)) throw input.error
  const target = trackerRetryTarget(input.taskChanges, input.changed, conflict.id)
  if (!target) throw input.error
  if (input.retried.has(target.plan)) {
    const { key, project } = target.plan.row
    const remedy = hostedTaskChangeSendOptions(key, project, input.options).conflictRemedy
    const reason = `task ${key} (${conflict.id}) changed on the hosted record while it was being collected; refresh with \`${remedy}\` and retry`
    input.taskChanges.splice(target.index, 1)
    input.deferred.push({ key, id: conflict.id, reason })
    return
  }
  const retry = await retryTrackerTaskChange(
    target.change,
    target.plan,
    conflict.currentRevision,
    input.sendOptions,
    input.adoptionRefusal,
  )
  if (retry.rejection) {
    input.taskChanges.splice(target.index, 1)
    input.rejected.push({ ...retry.rejection, status: 'rejected' })
  } else input.taskChanges[target.index] = retry.change!
  input.retried.add(target.plan)
}

async function sendTrackerTaskStage(
  changed: TrackerTaskRowPlan[],
  sendOptions: ReturnType<typeof hostedTaskChangeSendOptions>,
  adoptionRefusal: AdoptionRefusal,
  options?: HostedTaskWriteOptions,
) {
  const taskChanges: TrackerHostedChange[] = []
  const retried = new Set<TrackerTaskRowPlan>()
  const rejected: TrackerRejectedOutcome[] = []
  const deferred: DeferredTrackerPlan[] = []
  for (const plan of changed) {
    const prepared = await prepareTrackerTaskChange(plan, sendOptions, adoptionRefusal)
    if (prepared.rejection) rejected.push({ ...prepared.rejection, status: 'rejected' })
    else taskChanges.push(prepared.change!)
  }
  while (true) {
    if (!taskChanges.length) return { outcomes: rejected, deferred }
    try {
      const [outcomes] = await sendHostedChangesWithOutcomes([taskChanges], sendOptions)
      return { outcomes: [...outcomes!, ...rejected], deferred }
    } catch (error) {
      await applyTrackerConflictRetry({
        error,
        changed,
        taskChanges,
        retried,
        rejected,
        deferred,
        sendOptions,
        options,
        adoptionRefusal,
      })
    }
  }
}

async function prepareTrackerTaskChange(
  plan: TrackerTaskRowPlan,
  sendOptions: ReturnType<typeof hostedTaskChangeSendOptions>,
  adoptionRefusal: AdoptionRefusal,
): Promise<{
  change?: TrackerHostedChange
  rejection?: TrackerPlanRejection
}> {
  const change = trackerGuardedChange(plan)
  if (isGuardedTrackerTaskChange(change)) return { change }
  try {
    await hostedGetTask(change.id, sendOptions)
    return { change }
  } catch (error) {
    if (!isMissingHostedTask(error)) throw error
    return retryAbsentTrackerTaskChange(plan, sendOptions, adoptionRefusal)
  }
}

function rebindReportedAdoptions(
  outcomes: Awaited<ReturnType<typeof sendTrackerTaskStage>>['outcomes'],
  changed: TrackerTaskRowPlan[],
  adoptionRefusal: AdoptionRefusal,
) {
  for (const outcome of outcomes) {
    if (outcome.status === 'rejected' || !outcome.adoptedId) continue
    const plan = changed.find((candidate) => candidate.row.record_id === outcome.id)
    if (!plan) continue
    const reason = adoptionRefusal(plan, outcome.adoptedId)
    if (reason) Object.assign(outcome, { status: 'rejected', reason })
    else rebindPlan(plan, outcome.adoptedId)
  }
}

async function sendTrackerEvents(
  events: TrackerTaskRowPlan[],
  sendOptions: ReturnType<typeof hostedTaskChangeSendOptions>,
  rejected: TrackerPlanRejection[],
) {
  const accepted = new Set<string>()
  if (!events.length) return accepted
  const [outcomes] = await sendHostedChangesWithOutcomes(
    [events.map((plan) => statusEventRowHostedChange(plan.event!))],
    sendOptions,
  )
  for (const outcome of outcomes!) {
    if (outcome.status === 'rejected') rejected.push({ id: outcome.id, reason: outcome.reason })
    else accepted.add(outcome.id)
  }
  return accepted
}

export async function sendTrackerPlans(
  plans: TrackerTaskRowPlan[],
  adoptionRefusal: AdoptionRefusal,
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
  const { outcomes: taskOutcomes, deferred } = await sendTrackerTaskStage(
    changed,
    sendOptions,
    adoptionRefusal,
    options,
  )
  rebindReportedAdoptions(taskOutcomes, changed, adoptionRefusal)
  const acceptedTaskIds = new Set(
    taskOutcomes
      .filter((outcome) => outcome.status !== 'rejected')
      .map((outcome) => outcome.adoptedId ?? outcome.id),
  )
  const events = changed.filter(
    (plan) => acceptedTaskIds.has(plan.row.record_id) && plan.event !== null,
  )
  const rejected = taskOutcomes
    .filter((outcome) => outcome.status === 'rejected')
    .map((outcome) => ({ id: outcome.id, reason: outcome.reason }))
  const acceptedEventIds = await sendTrackerEvents(events, sendOptions, rejected)
  const accepted = plans.filter(
    (plan) =>
      !changed.includes(plan) ||
      (acceptedTaskIds.has(plan.row.record_id) &&
        (!plan.event || acceptedEventIds.has(plan.event.record_id))),
  )
  const adopted = new Map(
    accepted.flatMap((plan) =>
      plan.stored && plan.stored.record_id !== plan.row.record_id
        ? [[plan.stored.record_id, plan.row.record_id] as const]
        : [],
    ),
  )
  for (const plan of accepted) {
    const parent = plan.row.parent_record_id
    if (parent) plan.row.parent_record_id = adopted.get(parent) ?? parent
  }
  return { accepted, rejected, ...(deferred.length ? { deferred } : {}) }
}

type CollectorPorts = {
  conn: Database
  planTask(task: TrackerTask): TrackerTaskRowPlan
  applyPlans(
    plans: TrackerTaskRowPlan[],
    reject: (plan: TrackerTaskRowPlan, reason: string) => void,
  ): void
  adoptionRefusal: AdoptionRefusal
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
  const sent = await sendTrackerPlans(plans, input.ports.adoptionRefusal, input.options)
  const accepted = new Set(sent.accepted)
  input.ports.applyPlans(sent.accepted, (plan, reason) => {
    accepted.delete(plan)
    sent.rejected.push({ id: plan.row.record_id, reason })
  })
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
    deferred: sent.deferred,
  }
}
