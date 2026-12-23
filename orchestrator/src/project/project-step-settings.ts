// concern: project step settings
/** Judges a register write's step settings against the production catalogue of its space. */

import { db } from '../database/db.ts'
import { selectedStepCatalogue } from '../workflow/step-catalogue.ts'
import { stepSettingProblems } from '../workflow/workflow-step-plan.ts'
import {
  injectionSettingKey,
  missingFactSources,
  type WorkflowFactSource,
} from './project-injection.ts'
import type { Project } from './project-read.ts'

export function stepSettingWriteProblems(
  candidate: Pick<Project, 'name' | 'stack' | 'settings'>,
  supplied: Record<string, unknown> | undefined,
  spaceId: string | null,
): string[] {
  const steps = candidate.settings.steps
  // A write that supplies nothing, or a project with no step settings, has nothing to judge.
  if (!supplied || !steps || typeof steps !== 'object') return []
  return stepSettingProblems({
    steps,
    supplied,
    catalogueSteps: selectedStepCatalogue(undefined, db(), spaceId).definition.steps,
    missingFacts: (needs) => missingFactSources(candidate, needs as WorkflowFactSource[]),
    factWritten: (need) => Object.hasOwn(supplied, injectionSettingKey(need)),
  })
}
