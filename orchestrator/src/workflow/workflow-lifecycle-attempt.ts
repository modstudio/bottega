// concern: workflows
/** Best-effort lifecycle measurement written after a workflow floor closes. */

import type {
  LifecycleAttemptRecord,
  LifecycleChangeRecord,
} from '../../../shared/lifecycle-contract.ts'
import { ENGINE_OWNED_LIFECYCLE_STAGES } from '../../../shared/lifecycle-stages.ts'
import { nextAttemptNumber } from '../lifecycle/lifecycle-next.ts'
import type { CatalogueStep } from './step-catalogue-definition.ts'
import { workflowCursorBoundChange } from './workflow-cursor-change-arguments.ts'

export type WorkflowLifecycleAttemptPorts = {
  getChange(id: string): Promise<LifecycleChangeRecord>
  attempts(changeId: string): Promise<LifecycleAttemptRecord[]>
  write(input: {
    changeId: string
    session: string
    epoch: number
    stage: NonNullable<CatalogueStep['lifecycle']>
    step: string | null
    attempt: number
    outputs: string[]
    endedAt: string
  }): Promise<unknown>
  recordFailure(changeId: string, cause: string): void
}

export async function writeClosedStepLifecycleAttempt(input: {
  encodedArguments: string
  step: CatalogueStep
  session: string | null | undefined
  outputs: string[]
  ports: WorkflowLifecycleAttemptPorts
  now: string
}): Promise<string | null> {
  const changeId = workflowCursorBoundChange(input.encodedArguments)
  if (!changeId || !input.step.lifecycle) return null
  if ((ENGINE_OWNED_LIFECYCLE_STAGES as readonly string[]).includes(input.step.lifecycle))
    return null
  try {
    if (!input.session) throw new Error('the cursor has no owner session')
    const [change, attempts] = await Promise.all([
      input.ports.getChange(changeId),
      input.ports.attempts(changeId),
    ])
    const attempt = nextAttemptNumber(attempts, input.step.lifecycle)
    const written = await input.ports.write({
      changeId,
      session: input.session,
      epoch: change.epoch,
      stage: input.step.lifecycle,
      step: input.step.step ?? null,
      attempt,
      outputs: input.outputs,
      endedAt: input.now,
    })
    if (written === null) throw new Error('the lifecycle attempt write was refused')
    return null
  } catch (error) {
    const cause = error instanceof Error ? error.message : String(error)
    input.ports.recordFailure(changeId, cause)
    return `Warning: step closed, but lifecycle attempt measurement failed for change ${changeId}: ${cause}`
  }
}
