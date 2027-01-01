// concern: numbered workflow outcome and closing policy
/** Selects outcomes and tracker requirements from the cursor's kind and recorded trail. */
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { CatalogueStep } from './step-catalogue-definition.ts'
import type { ClosedStep } from './workflow-cursor-trail.ts'

// Older cursors never see these outcomes. Delete this table with the last unnumbered cursor.
const flowOutcomes: Readonly<Record<string, readonly string[]>> = {
  start: ['ready'],
  write: ['written', 'recorded'],
  diagnose: ['no-defect'],
  'confirm-write': ['confirmed', 'production'],
  'promote-release': ['promoted', 'stop-at-merge'],
  'close-task': ['recorded'],
}

export function cursorStepOutcomes(
  step: Pick<CatalogueStep, 'slug' | 'outcomes'>,
  numbered: boolean,
  closed?: readonly ClosedStep[],
) {
  if (numbered && closed && step.slug === 'close-task') {
    const unavailable = closeNeedsMergedPullRequest(numbered, closed) ? 'recorded' : 'partial'
    return step.outcomes?.filter((outcome) => outcome !== unavailable)
  }
  const flowOnly = Object.hasOwn(flowOutcomes, step.slug) ? flowOutcomes[step.slug] : undefined
  return numbered || !flowOnly
    ? step.outcomes
    : step.outcomes?.filter((outcome) => !flowOnly.includes(outcome))
}

/** A merge stays in the trail after the flow goes back, because the landed change stays landed. */
function closeNeedsMergedPullRequest(numbered: boolean, closed: readonly ClosedStep[]) {
  return !numbered || closed.some(({ slug, skipped }) => slug === 'merge-pr' && !skipped)
}

export function cursorClosingStep<Step extends CatalogueStep>(
  step: Step,
  numbered: boolean,
  closed: readonly ClosedStep[],
  outcome: string | undefined,
  facts: { tracker?: { states?: { active?: string; done?: string } } },
): Step {
  if (step.slug === 'start' && outcome === 'ready') {
    if (!numbered)
      throw new Error(
        `close the built task by handing it on with ${PLATFORM_SLUG} workflow handoff ship-task`,
      )
    return { ...step, dispatch: undefined, expectedStatus: facts.tracker?.states?.active }
  }
  if (step.slug !== 'close-task') return step
  if (closeNeedsMergedPullRequest(numbered, closed)) {
    if (numbered && outcome === 'recorded')
      throw new Error(
        'this flow merged a pull request; close the task with the done or partial outcome',
      )
    return step
  }
  if (outcome === 'partial')
    throw new Error(
      'This flow has no merged pull request. Close the task with the done or recorded outcome',
    )
  return {
    ...step,
    floor: ['tracker-transition'],
    requirePullRequest: false,
    expectedStatus: facts.tracker?.states?.done,
  }
}

export const CURSOR_BODY_CONDITIONS = ['flow', 'legacy', 'merged', 'unmerged'] as const

const cursorBodyBlock = new RegExp(
  `<!-- (${CURSOR_BODY_CONDITIONS.join('|')}) -->\\n([\\s\\S]*?)\\n<!-- end -->\\n*`,
  'g',
)

/** Step bodies may reserve a paragraph for one cursor kind or one closing path. */
export function cursorStepBody(body: string, flow: readonly ClosedStep[] | undefined) {
  const merged = closeNeedsMergedPullRequest(flow !== undefined, flow ?? [])
  const enabled: Record<(typeof CURSOR_BODY_CONDITIONS)[number], boolean> = {
    flow: flow !== undefined,
    legacy: flow === undefined,
    merged,
    unmerged: !merged,
  }
  return body
    .replace(cursorBodyBlock, (_match, condition: keyof typeof enabled, text: string) =>
      enabled[condition] ? `${text}\n\n` : '',
    )
    .trimEnd()
}

export function servedOutcomeFields(
  step: Pick<CatalogueStep, 'slug' | 'outcomes'>,
  flow: readonly ClosedStep[] | undefined,
  endsAt?: Record<string, string>,
): { outcomes?: string[]; endsAt?: Record<string, string> } {
  return { outcomes: cursorStepOutcomes(step, flow !== undefined, flow), endsAt }
}
