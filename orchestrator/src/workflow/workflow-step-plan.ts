// concern: workflows
/**
 * Decides which steps of a mode a project runs, and which project step settings are legal.
 * Must not read the database, the clock or the project register.
 */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { STEP_TOGGLES, type StepPlan, type StepToggle } from '../project/project-injection.ts'
import { workflowStepConditions } from './workflow-definition.ts'

export type { StepPlan, StepToggle } from '../project/project-injection.ts'

const OFF_FOR_PROJECT = 'off for this project'

export type OffStep = { slug: string; title: string; status: typeof OFF_FOR_PROJECT }

type PlanEntry = { slug: string; when?: Parameters<typeof workflowStepConditions>[0] }
type PlanStep = { slug: string; title: string; projectDefault?: StepToggle }

/**
 * Decide the effective step list of one mode.
 *
 * `recorded` is a cursor's stored plan: its choices win, and only steps it does not
 * name take the current setting. `null` is a cursor from before plans were stored,
 * which runs every step. `undefined` is a fresh composition.
 */
export function decideStepPlan<Entry extends PlanEntry>(input: {
  workflow: string
  mode: string
  project: string
  entries: readonly Entry[]
  catalogueSteps: readonly PlanStep[]
  settings?: StepPlan
  recorded?: StepPlan | null
  previewOnly?: boolean
}): { entries: Entry[]; offSteps: OffStep[]; notices: string[] } {
  const { entries, settings = {}, recorded } = input
  const bySlug = new Map(input.catalogueSteps.map((step) => [step.slug, step]))
  const missing = entries.find(({ slug }) => !bySlug.has(slug))
  if (missing)
    throw new Error(
      `workflow "${input.workflow}" mode "${input.mode}" names step "${missing.slug}" that is not in the step catalogue; ` +
        `add it with: ${PLATFORM_SLUG} workflow catalogue set --file <path> --reason <reason>, then promote it, or remove it from the workflow mode`,
    )
  const toggle = (slug: string): StepToggle => {
    const fallback = bySlug.get(slug)!.projectDefault
    // A required step runs even where an older version of it was recorded off.
    // This is deliberate for a repin too: the cursor adopts what the newer catalogue requires.
    if (recorded === null || fallback === undefined) return 'on'
    if (recorded && Object.hasOwn(recorded, slug)) return recorded[slug]!
    return settings[slug] ?? fallback
  }
  const off = new Set(entries.filter(({ slug }) => toggle(slug) === 'off').map(({ slug }) => slug))
  const enabled = entries.filter(({ slug }) => !off.has(slug))
  if (!input.previewOnly && entries.length && !enabled.length)
    throw new Error(
      `workflow "${input.workflow}" mode "${input.mode}" has every step off for project ${input.project}; ` +
        `turn one on with: ${stepSettingCommand(input.project, entries[0]!.slug, 'on')}`,
    )
  for (const entry of input.previewOnly ? [] : enabled) {
    if (!entry.when) continue
    const source = workflowStepConditions(entry.when).find(({ step }) => off.has(step))
    if (source)
      throw new Error(
        `step "${entry.slug}" depends on step "${source.step}", which is off for project ${input.project}; ` +
          `turn it on with: ${stepSettingCommand(input.project, source.step, 'on')}`,
      )
  }
  return {
    entries: enabled,
    offSteps: entries
      .filter(({ slug }) => off.has(slug))
      .map(({ slug }) => ({ slug, title: bySlug.get(slug)!.title, status: OFF_FOR_PROJECT })),
    notices: recorded === undefined ? ignoredOverrides(settings, bySlug) : [],
  }
}

function ignoredOverrides(settings: StepPlan, steps: ReadonlyMap<string, PlanStep>): string[] {
  return Object.entries(settings).flatMap(([slug, value]) => {
    const step = steps.get(slug)
    if (!step) return [`ignored project setting steps.${slug}: there is no such step`]
    return value === 'off' && step.projectDefault === undefined
      ? [`ignored project setting steps.${slug}: the step is required`]
      : []
  })
}

function stepSettingCommand(project: string, slug: string, value: StepToggle): string {
  return `${PLATFORM_SLUG} project set ${project} --settings '{"steps":{"${slug}":"${value}"}}'`
}

export const offStepRefusal = (project: string, slug: string): string =>
  `workflow step "${slug}" is off for this project (${project}); turn it on with: ${stepSettingCommand(project, slug, 'on')}`

/** The plan a composition records: every step it runs as on, every step it left out as off. */
export function composedStepPlan(composition: {
  steps: readonly { slug: string }[]
  offSteps?: readonly { slug: string }[]
}): StepPlan {
  return Object.fromEntries([
    ...composition.steps.map(({ slug }) => [slug, 'on'] as const),
    ...(composition.offSteps ?? []).map(({ slug }) => [slug, 'off'] as const),
  ])
}

export const storedStepPlan = (stored: string | null | undefined): StepPlan | null =>
  stored ? (JSON.parse(stored) as StepPlan) : null

/** The catalogue validator supplies `admits`, so this module stays free of its value registry. */
export function projectDefaultErrors(
  item: Record<string, unknown>,
  admits: (value: unknown) => boolean = (value) =>
    (STEP_TOGGLES as readonly unknown[]).includes(value),
): string[] {
  if (item.projectDefault === undefined) return []
  return admits(item.projectDefault)
    ? []
    : [`step "${String(item.slug ?? '')}" projectDefault must be on or off`]
}

/**
 * The step settings one register write must refuse. Only entries the write supplies are
 * judged, so an override a later catalogue orphaned never blocks an unrelated write;
 * a write to a fact's own setting rejudges every step left on.
 */
export function stepSettingProblems(input: {
  steps: StepPlan
  supplied: Record<string, unknown>
  catalogueSteps: readonly (PlanStep & { needs: readonly string[] })[]
  missingFacts: (needs: readonly string[]) => readonly string[]
  factWritten: (need: string) => boolean
}): string[] {
  const suppliedSteps = (input.supplied.steps ?? {}) as Record<string, unknown>
  return Object.entries(input.steps).flatMap(([slug, value]) => {
    const written = Object.hasOwn(suppliedSteps, slug)
    const step = input.catalogueSteps.find((candidate) => candidate.slug === slug)
    if (!step) return written ? [`steps.${slug}: there is no workflow step "${slug}"`] : []
    if (value === 'off')
      return written && step.projectDefault === undefined
        ? [`steps.${slug}: the step is required and cannot be turned off`]
        : []
    if (!written && !step.needs.some(input.factWritten)) return []
    return input
      .missingFacts(step.needs)
      .map((need) => `steps.${slug}: turning the step on needs the ${need} project fact`)
  })
}

/**
 * The plan a new cursor stores. A mode with no optional step has no choice to record and
 * stays null, which every reader serves as all steps on. A cursor that already stores a
 * plan is always rewritten, because a repin write cannot clear the stored one.
 */
export function recordedStepPlan(
  composition: {
    steps: readonly { slug: string; projectDefault?: StepToggle }[]
    offSteps?: readonly { slug: string }[]
  },
  stored?: string | null,
): StepPlan | undefined {
  return stored ||
    composition.offSteps?.length ||
    composition.steps.some((step) => step.projectDefault)
    ? composedStepPlan(composition)
    : undefined
}

export const storedPlanJson = (plan: StepPlan | undefined): string | null =>
  plan ? JSON.stringify(plan) : null

/** The selection that reads an existing cursor's recorded choices. */
export const recordedSelection = <Selection>(
  selection: Selection,
  cursor: { step_plan?: string | null },
) => ({ ...selection, stepPlan: storedStepPlan(cursor.step_plan) })
