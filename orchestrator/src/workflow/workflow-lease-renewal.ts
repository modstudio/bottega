// concern: workflow lifecycle lease renewal
/** Renews the fenced lifecycle lease before a command acts on a bound cursor. */

import type { Database } from 'bun:sqlite'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { LifecycleChangeRecord } from '../../../shared/lifecycle-contract.ts'
import { LIFECYCLE_LEASE_MAX_SECONDS } from '../../../shared/lifecycle-contract.ts'
import { renderRefusalLine } from '../../../shared/refusal.ts'
import { foreignChangeLeaseHeld } from '../lifecycle/change-lease.ts'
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
import { LifecycleMoveRefusal, lifecycleRefusal } from '../record/record-lifecycle-refusal.ts'
import {
  resolveTaskFlowDestination,
  taskFlowWriteTarget,
} from '../record/record-task-flow-write-target.ts'
import { type FlowCursorRow, refuseUnsupportedFlow } from './flow-cursor-row.ts'
import { flowCursorStore, flowProjectClient } from './flow-cursor-store.ts'
import { taskFlowReadStore } from './task-flow-store.ts'
import type { TaskFlowStageCursorRow } from './task-flow-store-types.ts'
import { listedRowChange } from './workflow-cursor-change-arguments.ts'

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
      const { id, taskKey, number } = input.change
      const label = taskKey === null ? `flow ${number}` : `change ${taskKey}`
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
  flow?: FlowCursorRow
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
  const changeId = input.flow?.record_id ?? listedRowChange(input.row)
  if (!changeId) return
  if (!input.session)
    throw new Error(
      `cursor ${input.row.id} is bound to a change but the caller has no session; run ${PLATFORM_SLUG} change resume ${input.row.workflow_key}`,
    )
  const { client, destination } = await boundCursorTarget(input)
  const change =
    input.flow?.position.change ??
    input.row.listed_flow?.change ??
    (await client.getLifecycleChange(changeId, destination))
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
    if (input.flow && current.ownerSession !== input.session)
      throw new LifecycleMoveRefusal(lifecycleRefusal.fenced(current))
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

/** Re-read the attempt after renewing so its move uses the current owner epoch. */
export async function renewOwnedFlow(
  row: FlowCursorRow,
  operation: 'serve' | 'next' | 'abandon' | 'await' | 'rule',
  session: string | null | undefined,
  database: Database,
  overrides?: RecordTaskFlowClient,
): Promise<FlowCursorRow> {
  const { change } = row.position
  if (
    (operation === 'await' || operation === 'rule') &&
    (!session || change.ownerSession !== session)
  )
    throw new LifecycleMoveRefusal(lifecycleRefusal.fenced(change))
  refuseUnsupportedFlow(row, operation, { session })
  if (change.leaseUntil && Date.parse(change.leaseUntil) >= Date.now()) return row
  const { client, destination } = await flowProjectClient(row.project, database, overrides)
  await renewBoundCursorLease({ row, flow: row, session, database, lifecycle: client, destination })
  const store = flowCursorStore(
    client,
    destination,
    {
      project: row.project,
      taskRecordId: row.task_record_id,
    },
    () => row.definition,
  )
  const current = await store.read(row.record_id)
  if (!current || current.revision !== row.revision || current.attempt_id !== row.attempt_id)
    throw new Error(`flow ${row.id} step ${row.step_slug} changed; rerun the command`)
  refuseUnsupportedFlow(current, operation, { session })
  return current
}
