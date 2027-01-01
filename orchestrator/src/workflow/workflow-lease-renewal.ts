// concern: workflow lifecycle lease renewal
/** Renews the fenced lifecycle lease before a command acts on a bound cursor. */

import type { Database } from 'bun:sqlite'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type {
  LifecycleChangeRecord,
  ListedLifecycleFlow,
} from '../../../shared/lifecycle-contract.ts'
import { LIFECYCLE_LEASE_MAX_SECONDS } from '../../../shared/lifecycle-contract.ts'
import { renderRefusalLine } from '../../../shared/refusal.ts'
import { changeLabel } from '../lifecycle/change-label.ts'
import { changeLeaseHeld, foreignChangeLeaseHeld } from '../lifecycle/change-lease.ts'
import { lifecycleLeaseHeldRefusal } from '../lifecycle/lifecycle-lease-refusal.ts'
import { projectByName } from '../project/project-read.ts'
import { lifecycleProjectClient } from '../record/lifecycle-client-selection.ts'
import { machineId } from '../record/machine-identity.ts'
import { recordApiClient } from '../record/record-api-client.ts'
import type { RecordLifecycleClient } from '../record/record-api-client-lifecycle.ts'
import { LifecycleLeaseHeldError } from '../record/record-api-client-lifecycle.ts'
import type { RecordWriteDestination } from '../record/record-api-client-paths.ts'
import { RecordApiRequestError } from '../record/record-api-client-response.ts'
import type { RecordTaskFlowClient } from '../record/record-api-client-task-flow.ts'
import {
  resolveTaskFlowDestination,
  taskFlowWriteTarget,
} from '../record/record-task-flow-write-target.ts'
import { clearSessionPrompt } from '../session/session-prompt-marker.ts'
import type { FlowCursorRow } from './flow-cursor-row.ts'
import { flowProjectClient, readFlowPosition } from './flow-cursor-store.ts'
import { taskFlowReadStore } from './task-flow-store.ts'
import type { TaskFlowStageCursorRow } from './task-flow-store-types.ts'
import { rowChange } from './workflow-cursor-worktrees.ts'

function handleHeldLease(
  change: Pick<LifecycleChangeRecord, 'taskKey' | 'number'>,
  error: LifecycleLeaseHeldError,
  notice: ((line: string) => void) | undefined,
): void {
  const refusal = lifecycleLeaseHeldRefusal(change.taskKey, error, change.number)
  if (!notice) throw refusal
  notice(renderRefusalLine(refusal.refusalDetail))
}

async function retakeBoundCursorLease(input: {
  client: RecordLifecycleClient
  change: Pick<LifecycleChangeRecord, 'id' | 'taskKey' | 'number'>
  session: string
  destination: RecordWriteDestination
  heldNotice?: (line: string) => void
  machine?: string
}): Promise<number | undefined> {
  const machine = input.machine ?? machineId()
  try {
    const lease = await input.client.takeLifecycleLease(
      input.change.id,
      {
        session: input.session,
        machine,
        ttlSeconds: LIFECYCLE_LEASE_MAX_SECONDS,
      },
      input.destination,
    )
    return lease.epoch
  } catch (error) {
    if (error instanceof LifecycleLeaseHeldError) {
      handleHeldLease(input.change, error, input.heldNotice)
      return
    }
    if (error instanceof RecordApiRequestError && error.code === 'lifecycle_write_fenced') {
      const { id, taskKey } = input.change
      const label = changeLabel(input.change)
      const remedy = taskKey === null ? `show ${id}` : `resume ${taskKey}`
      throw new Error(`${label} lease was lost; run ${PLATFORM_SLUG} change ${remedy}`)
    }
    throw error
  }
}

type LeaseRenewal = {
  row: TaskFlowStageCursorRow & {
    listed_flow?: import('../../../shared/lifecycle-contract.ts').ListedLifecycleFlow
  }
  session: string | null | undefined
  database: Database
  lifecycle?: RecordLifecycleClient
  destination?: RecordWriteDestination
  heldNotice?: (line: string) => void
  machine?: string
}

async function boundCursorTarget(input: LeaseRenewal) {
  const supplied = Boolean(input.lifecycle && input.destination)
  const flowTarget =
    input.row.listed_flow && !supplied
      ? await lifecycleProjectClient(projectByName(input.row.project, input.database)!, {
          database: input.database,
        })
      : undefined
  const client = input.lifecycle ?? flowTarget?.client ?? recordApiClient()
  const destination =
    input.destination ??
    flowTarget?.destination ??
    (await resolveTaskFlowDestination(
      taskFlowWriteTarget(input.row.project, input.database),
      recordApiClient(),
    ))
  return { client, destination }
}

export async function renewBoundCursorLease(input: LeaseRenewal): Promise<number | undefined> {
  const changeId = rowChange(input.row)
  if (!changeId) return
  if (!input.session && input.row.workflow_key)
    throw new Error(
      `cursor ${input.row.id} is bound to a change but the caller has no session; run ${PLATFORM_SLUG} change resume ${input.row.workflow_key}`,
    )
  const { client, destination } = await boundCursorTarget(input)
  const change =
    input.row.listed_flow?.change ?? (await client.getLifecycleChange(changeId, destination))
  if (!input.session)
    throw new Error(
      `${changeLabel(change)} needs a caller session; run ${PLATFORM_SLUG} change show ${change.id}`,
    )
  try {
    await client.renewLifecycleLease(
      changeId,
      {
        session: input.session,
        epoch: change.epoch,
        ttlSeconds: LIFECYCLE_LEASE_MAX_SECONDS,
      },
      destination,
    )
    return change.epoch
  } catch (error) {
    if (!(error instanceof RecordApiRequestError) || error.code !== 'lifecycle_write_fenced')
      throw error
    const current = await client.getLifecycleChange(changeId, destination)
    // A flow closed after it was listed has no owner; retaking would lease finished work.
    if (input.row.listed_flow && current.outcome !== null) return
    if (foreignChangeLeaseHeld(current, input.session, Date.now())) {
      handleHeldLease(
        current,
        new LifecycleLeaseHeldError(current.ownerSession, current.leaseUntil),
        input.heldNotice,
      )
      return
    }
    return retakeBoundCursorLease({
      client,
      change: current,
      session: input.session,
      destination,
      heldNotice: input.heldNotice,
      machine: input.machine,
    })
  }
}

/** Renew every change-bound cursor owned by this session in the command's project. */
export async function renewSessionBoundCursorLeases(input: {
  project: string
  session: string | null | undefined
  database: Database
  notice?: (line: string) => void
}): Promise<void> {
  if (!input.session) return
  const rows = await taskFlowReadStore(input.database).listOpenStages({
    project: input.project,
    sessionId: input.session,
  })
  for (const row of rows) {
    await renewBoundCursorLease({
      row,
      session: input.session,
      database: input.database,
      heldNotice: input.notice,
    })
  }
}

type FlowLeaseRow =
  | FlowCursorRow
  | (TaskFlowStageCursorRow & {
      listed_flow: ListedLifecycleFlow
    })

const FLOW_LEASE_MARGIN_MS = 60_000

const flowLeaseChange = (row: FlowLeaseRow) =>
  'position' in row ? row.position.change : row.listed_flow.change

/** Refuse a caller that may not write to a flow now, before a command spends or records anything. */
export function refuseHeldFlow(
  row: FlowLeaseRow,
  session: string | null | undefined,
  now = Date.now(),
): asserts session is string {
  if (!session)
    throw new Error(
      `${changeLabel({ taskKey: null, number: row.id })} needs a caller session; run the command from a session`,
    )
  const change = flowLeaseChange(row)
  if (foreignChangeLeaseHeld(change, session, now))
    throw lifecycleLeaseHeldRefusal(
      null,
      new LifecycleLeaseHeldError(change.ownerSession, change.leaseUntil),
      row.id,
    )
}

/** The holder may write to a flow; any session may take it once its lease expired or was released. */
export async function renewOwnedFlow<T extends FlowLeaseRow>(
  row: T,
  session: string | null | undefined,
  database: Database,
  overrides?: RecordTaskFlowClient,
  notice?: (line: string) => void,
): Promise<T> {
  const change = flowLeaseChange(row)
  const now = Date.now()
  refuseHeldFlow(row, session, now)
  // A question is written before the fenced move, so a lease about to end is renewed first.
  if (changeLeaseHeld(change, session, now + FLOW_LEASE_MARGIN_MS)) return row
  const target = await flowProjectClient(row.project, database, overrides)
  const { client, destination } = target
  const lease = await takeFlowLease(row.id, change.id, session, target)
  const takeover = flowTakeover(row.id, change, session)
  const current = await readFlowPosition(client, destination, change.id, change.projectId)
  const previous = 'position' in row ? row.position.attempt : row.listed_flow.attempts.at(-1)
  const attempt = current?.attempts.find(
    ({ step, status }) => step !== null && (status === 'running' || status === 'waiting'),
  )
  if (
    !current ||
    !attempt ||
    !previous ||
    attempt.id !== previous.id ||
    Date.parse(attempt.updatedAt) !== row.revision ||
    current.change.taskKey !== change.taskKey ||
    current.change.ownerSession !== session ||
    current.change.epoch !== lease.epoch
  )
    throw new Error(
      [
        takeover,
        `${changeLabel({ taskKey: null, number: row.id })} step ${row.step_slug} changed; rerun the command`,
      ]
        .filter(Boolean)
        .join(' '),
    )
  if (takeover) {
    clearSessionPrompt(change.ownerSession)
    notice?.(takeover)
  }
  return 'position' in row
    ? { ...row, session_id: session, position: { change: current.change, attempt } }
    : { ...row, session_id: session, listed_flow: { ...row.listed_flow, change: current.change } }
}

function flowTakeover(
  number: number,
  { ownerSession, leaseUntil }: Pick<LifecycleChangeRecord, 'ownerSession' | 'leaseUntil'>,
  session: string,
): string | null {
  if (ownerSession === session) return null
  return ownerSession && leaseUntil
    ? `Took over ${changeLabel({ taskKey: null, number })} from session ${ownerSession}, whose hold ended at ${leaseUntil}.`
    : `Took over ${changeLabel({ taskKey: null, number })} after its lease was released.`
}

async function takeFlowLease(
  number: number,
  id: string,
  session: string,
  { client, destination }: Awaited<ReturnType<typeof flowProjectClient>>,
) {
  try {
    return await client.takeLifecycleLease(
      id,
      {
        session,
        machine: machineId(),
        ttlSeconds: LIFECYCLE_LEASE_MAX_SECONDS,
      },
      destination,
    )
  } catch (error) {
    if (error instanceof LifecycleLeaseHeldError)
      throw lifecycleLeaseHeldRefusal(null, error, number)
    throw error
  }
}
