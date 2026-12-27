// concern: workflow lifecycle lease renewal
/** Renews the fenced lifecycle lease before a command acts on a bound cursor. */

import type { Database } from 'bun:sqlite'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { lifecycleLeaseHeldRefusal } from '../lifecycle/lifecycle-lease-refusal.ts'
import { recordApiClient } from '../record/record-api-client.ts'
import type { RecordLifecycleClient } from '../record/record-api-client-lifecycle.ts'
import { LifecycleLeaseHeldError } from '../record/record-api-client-lifecycle.ts'
import type { RecordWriteDestination } from '../record/record-api-client-paths.ts'
import { RecordApiRequestError } from '../record/record-api-client-response.ts'
import { LIFECYCLE_LEASE_MAX_SECONDS } from '../record/record-lifecycle.ts'
import {
  resolveTaskFlowDestination,
  taskFlowWriteTarget,
} from '../record/record-task-flow-write-client.ts'
import { taskFlowReadStore } from './task-flow-store.ts'
import type { TaskFlowStageCursorRow } from './task-flow-store-types.ts'
import { workflowCursorBoundChange } from './workflow-cursor-change-arguments.ts'

export async function renewBoundCursorLease(input: {
  row: TaskFlowStageCursorRow
  session: string | null | undefined
  database: Database
  lifecycle?: RecordLifecycleClient
  destination?: RecordWriteDestination
}): Promise<void> {
  const changeId = workflowCursorBoundChange(input.row.args)
  if (!changeId) return
  if (!input.session)
    throw new Error(
      `cursor ${input.row.id} is bound to a change but the caller has no session; run ${PLATFORM_SLUG} change resume ${input.row.workflow_key}`,
    )
  const client = input.lifecycle ?? recordApiClient()
  const destination =
    input.destination ??
    (await resolveTaskFlowDestination(
      taskFlowWriteTarget(input.row.project, input.database),
      recordApiClient(),
    ))
  const change = await client.getLifecycleChange(changeId, destination)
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
  } catch (error) {
    if (!(error instanceof RecordApiRequestError) || error.code !== 'lifecycle_write_fenced')
      throw error
    const current = await client.getLifecycleChange(changeId, destination)
    if (
      current.ownerSession &&
      current.ownerSession !== input.session &&
      current.leaseUntil &&
      Date.parse(current.leaseUntil) > Date.now()
    )
      throw lifecycleLeaseHeldRefusal(
        current.taskKey,
        new LifecycleLeaseHeldError(current.ownerSession, current.leaseUntil),
      )
    throw new Error(
      `change ${current.taskKey} lease was lost; run ${PLATFORM_SLUG} change resume ${current.taskKey}`,
    )
  }
}

/** Renew every change-bound cursor owned by this session in the command's project. */
export async function renewSessionBoundCursorLeases(input: {
  project: string
  session: string | null | undefined
  database: Database
}): Promise<void> {
  if (!input.session) return
  const rows = await taskFlowReadStore(input.database).listOpenStages({
    project: input.project,
    sessionId: input.session,
  })
  for (const row of rows)
    await renewBoundCursorLease({ row, session: input.session, database: input.database })
}
