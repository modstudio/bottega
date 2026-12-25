// concern: workflows
/**
 * Owns every value list this binary declares for a field of a step or workflow file, and which
 * values a validation admits. An import tolerates a value the binary does not declare, because
 * the branch that writes the file may carry the code that declares it; every other write refuses.
 */
import { JOBS } from '../jobs/jobs.ts'
import { STEP_TOGGLES, workflowFactSources } from '../project/project-injection.ts'
import { autonomyPresets, autonomyStages, autonomyValues } from './autonomy.ts'
import { STEP_LAND_ACTIONS } from './step-catalogue-definition.ts'
import { COMMAND_EVIDENCE, floorKinds } from './workflow-floor-kinds.ts'
import { dispatchWaiverFacts } from './workflow-run-obligation.ts'

const listed = (values: readonly string[]) => (value: string) => values.includes(value)
const isJob = (value: string) => Object.hasOwn(JOBS, value)

/** Keyed by the file field that names the value. A validator reads allowed values only here. */
export const DECLARED_VALUES = {
  autonomy: listed(autonomyValues),
  stage: listed(autonomyStages),
  jobs: isJob,
  judges: isJob,
  actions: listed(STEP_LAND_ACTIONS),
  floor: listed(floorKinds),
  outcomeFloors: listed(floorKinds),
  dispatch: listed(['required']),
  dispatchWaivedBy: listed(dispatchWaiverFacts),
  commandEvidence: listed(COMMAND_EVIDENCE),
  needs: listed(workflowFactSources),
  projectDefault: listed(STEP_TOGGLES),
  defaultPreset: listed(autonomyPresets),
} satisfies Record<string, (value: string) => boolean>

export type DeclaredField = keyof typeof DECLARED_VALUES

const retiredFloorKinds: ReadonlyMap<string, string> = new Map([['human-ruling', 'ruling']])

/**
 * Spellings a stored catalogue may still hold, by field. A read rewrites each one, so no later
 * code declares it again and an import never keeps it.
 */
const RETIRED_SPELLINGS: Partial<Record<DeclaredField, ReadonlyMap<string, string>>> = {
  autonomy: new Map([['manual', 'ask']]),
  floor: retiredFloorKinds,
  outcomeFloors: retiredFloorKinds,
}

/** The spelling a stored value is read as. */
export const currentSpelling = (field: DeclaredField, value: string): string =>
  RETIRED_SPELLINGS[field]?.get(value) ?? value
export type UnknownDeclaredValue = { field: DeclaredField; value: string }
/** Receives each undeclared value an import keeps. Absent means the validation is strict. */
export type TolerateUnknownValue = (unknown: UnknownDeclaredValue) => void

/**
 * Does this validation admit the value in this field? A declared value always; an undeclared
 * non-empty string only when tolerated; a retired spelling or a value of any other type never.
 */
export function admitsDeclaredValue(
  field: DeclaredField,
  value: unknown,
  tolerate?: TolerateUnknownValue,
): boolean {
  if (typeof value !== 'string') return false
  if (DECLARED_VALUES[field](value)) return true
  if (!tolerate || !value || RETIRED_SPELLINGS[field]?.has(value)) return false
  tolerate({ field, value })
  return true
}
