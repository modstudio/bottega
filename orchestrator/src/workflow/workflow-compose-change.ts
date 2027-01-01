// concern: workflow compose lifecycle binding
/** Opens the hosted lifecycle change that feature and fix plan-task cursors carry. */

import type { Database } from 'bun:sqlite'
import { LIFECYCLE_LEASE_MAX_SECONDS } from '../../../shared/lifecycle-contract.ts'
import { lifecycleLeaseHeldRefusal } from '../lifecycle/lifecycle-lease-refusal.ts'
import { lifecycleService, selectLatestOpenChange } from '../lifecycle/lifecycle-service.ts'
import { machineId } from '../record/machine-identity.ts'
import { recordApiClient } from '../record/record-api-client.ts'
import type { RecordLifecycleClient } from '../record/record-api-client-lifecycle.ts'
import { LifecycleLeaseHeldError } from '../record/record-api-client-lifecycle.ts'
import type { RecordWriteDestination } from '../record/record-api-client-paths.ts'
import {
  resolveTaskFlowDestination,
  taskFlowWriteTarget,
} from '../record/record-task-flow-write-target.ts'
import { applyRecordWriteAuthority } from '../record/record-write-authority.ts'
import { plansTask } from './work-phase.ts'

export function planTaskComposeOpensChange(input: {
  workflow: string
  mode: string
  taskKey: string
}): boolean {
  return (
    plansTask(input) && (input.mode === 'feature' || input.mode === 'fix') && Boolean(input.taskKey)
  )
}

export async function planTaskComposeChange(input: {
  workflow: string
  mode: string
  project: string
  projectId: string
  taskKey: string
  session: string | null | undefined
  database: Database
  lifecycle?: RecordLifecycleClient
  destination?: RecordWriteDestination
}): Promise<string | null> {
  if (!planTaskComposeOpensChange(input)) return null
  if (!input.session)
    throw new Error('plan-task change compose requires an active session identity')
  return applyRecordWriteAuthority(
    {
      local: () => null,
      hosted: async () => {
        const client = input.lifecycle ?? recordApiClient()
        const destination =
          input.destination ??
          (await resolveTaskFlowDestination(
            taskFlowWriteTarget(input.project, input.database),
            recordApiClient(),
          ))
        try {
          const change = await lifecycleService(client).openOrReuse(
            {
              projectId: input.projectId,
              taskKey: input.taskKey,
              mode: 'default',
              session: input.session!,
              machine: machineId(),
              ttlSeconds: LIFECYCLE_LEASE_MAX_SECONDS,
            },
            destination,
            selectLatestOpenChange,
          )
          return change.id
        } catch (error) {
          if (error instanceof LifecycleLeaseHeldError)
            throw lifecycleLeaseHeldRefusal(input.taskKey, error)
          throw error
        }
      },
    },
    input.database,
  )
}
