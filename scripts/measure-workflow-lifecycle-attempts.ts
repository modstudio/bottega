/** Reports lifecycle attempt coverage for locally recorded change-bound workflow closes. */

import { db } from '../orchestrator/src/database/db.ts'
import { projectByName } from '../orchestrator/src/project/project-read.ts'
import { registerStandardRuntime } from '../orchestrator/src/runtime/runtime-registration.ts'
import { selectedStepCatalogue } from '../orchestrator/src/workflow/step-catalogue.ts'
import type { CatalogueStep } from '../orchestrator/src/workflow/step-catalogue-definition.ts'
import { workflowCursorBoundChange } from '../orchestrator/src/workflow/workflow-cursor-change-arguments.ts'
import { listWorkflowCursors } from '../orchestrator/src/workflow/workflow-cursor-list.ts'
import {
  type ClosedStep,
  closedStepsFromTrail,
} from '../orchestrator/src/workflow/workflow-cursor-trail.ts'
import type { WorkflowLifecycleAttemptPorts } from '../orchestrator/src/workflow/workflow-lifecycle-attempt.ts'
import { productionWorkflowLifecycleAttemptPorts } from '../orchestrator/src/workflow/workflow-lifecycle-attempt-ports.ts'
import { workflowReadSpaceFor } from '../orchestrator/src/workflow/workflow-read-space.ts'
import type { LifecycleAttemptRecord } from '../shared/lifecycle-contract.ts'
import { isEngineOwnedLifecycleStage } from '../shared/lifecycle-stages.ts'

export type LifecycleAttemptCoverage = {
  lines: string[]
  deficit: number
}

export function measureWorkflowLifecycleAttempts(input: {
  cursor: number
  encodedArguments: string
  closed: readonly ClosedStep[]
  attempts: readonly LifecycleAttemptRecord[]
  catalogue: readonly CatalogueStep[]
}): LifecycleAttemptCoverage {
  if (!workflowCursorBoundChange(input.encodedArguments)) return { lines: [], deficit: 0 }
  const lines: string[] = []
  const seen = new Map<string, number>()
  let deficit = 0
  for (const closed of input.closed) {
    if (closed.skipped) {
      lines.push(`cursor ${input.cursor} ${closed.n} ${closed.slug}: skipped`)
      continue
    }
    const step = input.catalogue.find((candidate) => candidate.slug === closed.slug)
    const stage = step?.lifecycle
    if (!stage) {
      lines.push(`cursor ${input.cursor} ${closed.n} ${closed.slug}: unbound`)
      continue
    }
    const subStep = step.step ?? null
    if (isEngineOwnedLifecycleStage(stage)) {
      lines.push(`cursor ${input.cursor} ${closed.n} ${closed.slug}: ${stage} -> engine-owned`)
      continue
    }
    const identity = `${stage}\u0000${subStep ?? ''}`
    const ordinal = (seen.get(identity) ?? 0) + 1
    seen.set(identity, ordinal)
    const matching = input.attempts
      .filter((candidate) => candidate.stage === stage && candidate.step === subStep)
      .sort((a, b) => a.attempt - b.attempt)
    const attempt = matching[ordinal - 1]
    if (!attempt) deficit += 1
    lines.push(
      `cursor ${input.cursor} ${closed.n} ${closed.slug}: ${stage}${subStep ? `/${subStep}` : ''} -> ${attempt ? `attempt ${attempt.attempt}` : 'missing'}`,
    )
  }
  return { lines, deficit }
}

export async function measureWorkflowLifecycleAttemptCursors(
  database: ReturnType<typeof db>,
  attemptPorts: (
    project: string,
    database: ReturnType<typeof db>,
  ) => Pick<WorkflowLifecycleAttemptPorts, 'attempts'> = productionWorkflowLifecycleAttemptPorts,
): Promise<string[]> {
  const cursors = await listWorkflowCursors({ all: true }, database)
  const lines: string[] = []
  let missing = 0
  for (const cursor of cursors) {
    const changeId = workflowCursorBoundChange(cursor.args)
    if (!changeId) continue
    if (!projectByName(cursor.project, database))
      throw new Error(`cursor ${cursor.id} project ${cursor.project} is not registered`)
    const attempts = await attemptPorts(cursor.project, database).attempts(changeId)
    const catalogue = selectedStepCatalogue(
      cursor.catalogue_version,
      database,
      workflowReadSpaceFor(database, cursor.project),
    ).definition.steps
    const measured = measureWorkflowLifecycleAttempts({
      cursor: cursor.id,
      encodedArguments: cursor.args,
      closed: closedStepsFromTrail(cursor.closed),
      attempts,
      catalogue,
    })
    lines.push(...measured.lines)
    missing += measured.deficit
  }
  lines.push(`Closed steps without a row: ${missing}`)
  return lines
}

async function main() {
  for (const line of await measureWorkflowLifecycleAttemptCursors(db())) console.log(line)
}

if (import.meta.main) {
  registerStandardRuntime()
  await main()
}
