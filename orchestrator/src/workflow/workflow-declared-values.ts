// concern: workflows
/**
 * Owns every value list this binary declares for a field of a step or workflow file, and which
 * values a validation admits. An import tolerates a value the binary does not declare, because
 * the branch that writes the file may carry the code that declares it; every other write refuses.
 */
import { JOBS } from '../jobs/jobs.ts'
import { STEP_TOGGLES, workflowFactSources } from '../project/project-injection.ts'
import { autonomyPresets, autonomyStages, autonomyValues } from './autonomy.ts'
import { floorKinds } from './workflow-floor-kinds.ts'
import { dispatchWaiverFacts } from './workflow-run-obligation.ts'

const listed = (values: readonly string[]) => (value: string) => values.includes(value)
const isJob = (value: string) => Object.hasOwn(JOBS, value)

/** Keyed by the file field that names the value. A validator reads allowed values only here. */
export const DECLARED_VALUES = {
  autonomy: listed(autonomyValues),
  stage: listed(autonomyStages),
  jobs: isJob,
  judges: isJob,
  actions: listed(['pr-create', 'pr-merge']),
  floor: listed(floorKinds),
  outcomeFloors: listed(floorKinds),
  dispatch: listed(['required']),
  dispatchWaivedBy: listed(dispatchWaiverFacts),
  commandEvidence: listed(['gate', 'pull-request']),
  needs: listed(workflowFactSources),
  projectDefault: listed(STEP_TOGGLES),
  defaultPreset: listed(autonomyPresets),
} satisfies Record<string, (value: string) => boolean>

export type DeclaredField = keyof typeof DECLARED_VALUES
export type UnknownDeclaredValue = { field: DeclaredField; value: string }
/** Receives each undeclared value an import keeps. Absent means the validation is strict. */
export type TolerateUnknownValue = (unknown: UnknownDeclaredValue) => void

/**
 * Does this validation admit the value in this field? A declared value always; an undeclared
 * non-empty string only when tolerated; a value of any other type never.
 */
export function admitsDeclaredValue(
  field: DeclaredField,
  value: unknown,
  tolerate?: TolerateUnknownValue,
): boolean {
  if (typeof value !== 'string') return false
  if (DECLARED_VALUES[field](value)) return true
  if (!tolerate || !value) return false
  tolerate({ field, value })
  return true
}
