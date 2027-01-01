// concern: workflows
/** The stored step catalogue definition shared by lifecycle and rendering modules. */

import type { LifecycleStage, LifecycleSubStep } from '../../../shared/lifecycle-stages.ts'
import type { WorkflowFactSource } from '../project/project-injection.ts'
import type { AutonomyStage, AutonomyValue } from './autonomy.ts'
import type { CommandEvidence, FloorKind } from './workflow-floor.ts'
import type { DispatchWaiverFact } from './workflow-run-obligation.ts'

export const STEP_LAND_ACTIONS = ['pr-create', 'pr-merge'] as const
export type StepLandAction = (typeof STEP_LAND_ACTIONS)[number]

export type FloorEntry = FloorKind | `{{${string}}}`

export type CatalogueStep = {
  slug: string
  title: string
  body: string
  floor: FloorEntry[]
  outcomes?: string[]
  rulingOutcomes?: string[]
  outcomeFloors?: Record<string, FloorKind[]>
  endsAt?: Record<string, string>
  reenter?: { to: string; outcome: string }
  deferrable?: FloorKind[]
  expectedExitCodes?: Record<string, number>
  expectedStatus?: string | string[]
  requirePullRequest?: boolean
  operatorRuling?: boolean
  sections?: string[]
  commandEvidence?: CommandEvidence
  jobs: string[]
  dispatch?: 'required'
  dispatchWaivedBy?: DispatchWaiverFact[]
  judges?: string[]
  actions: string[]
  /** Optional only when reading a stored catalogue created before stages existed. */
  stage?: AutonomyStage
  /** Optional only when reading stored catalogue history created before lifecycle bindings existed. */
  lifecycle?: LifecycleStage
  /** Optional lifecycle sub-step, used by plan and review attempts. */
  step?: LifecycleSubStep
  autonomy: AutonomyValue
  needs: WorkflowFactSource[]
  /** Absent means required: no project setting can turn the step off. */
  projectDefault?: 'on' | 'off'
}

export type CatalogueSequence = {
  slug: string
  title: string
  steps: string[]
}

export type StepCatalogueDefinition = {
  steps: CatalogueStep[]
  sequences?: CatalogueSequence[]
}
