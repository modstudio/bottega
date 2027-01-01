import { isClosedStageState, type TaskFlowStageState } from '../record/record-task-flow-contract.ts'
import { type WorkflowStepWhen, workflowStepConditions } from './workflow-definition.ts'
import { storedStepPlan } from './workflow-step-plan.ts'

export type CursorState = TaskFlowStageState

export type CursorValue = {
  ordinal: number
  stepSlug: string
  state: CursorState
}

export type CursorTransitionRequest =
  | { kind: 'serve'; ordinal: number; slug: string }
  | { kind: 'next'; total: number; nextSlug: string | null }

export type CursorTransition =
  | { action: 'serve'; ordinal: number; slug: string; move: boolean; resume: boolean }
  | { action: 'finish' }
  | { action: 'refuse'; reason: 'compose-first' | 'ahead' | 'state' | 'not-started' }

export type CursorStartDecision = 'insert' | 'reuse' | 'retire'

export type WorkflowCursorHandoffLink = {
  record_id: string
  handed_off_from_record_id: string | null
}

export function resolveWorkflowCursorSuccessor(
  recordId: string | null,
  rows: readonly WorkflowCursorHandoffLink[],
): string | null {
  if (!recordId) return null
  const successors = new Map(
    rows
      .filter((row) => row.handed_off_from_record_id !== null)
      .map((row) => [row.handed_off_from_record_id!, row.record_id]),
  )
  let current = recordId
  const visited = new Set<string>()
  while (!visited.has(current)) {
    visited.add(current)
    const successor = successors.get(current)
    if (!successor) break
    current = successor
  }
  return current
}

export const cursorOwnerVerbs = [
  'serve',
  'await',
  'advance',
  'compose',
  'handoff',
  'rule',
  'abandon',
  'resume',
] as const
export type CursorOwnerVerb = (typeof cursorOwnerVerbs)[number]
export const cursorOwnerReplacingVerbs: ReadonlySet<CursorOwnerVerb> = new Set([
  'advance',
  'compose',
  'handoff',
  'resume',
])
declare const cursorOwnerBrand: unique symbol
export type CursorOwner = string & { readonly [cursorOwnerBrand]: true }

/** Mark an owner copied unchanged from a stored cursor or hosted stage. */
function storedCursorOwner(value: string): CursorOwner
function storedCursorOwner(value: null): null
function storedCursorOwner(value: string | null): CursorOwner | null
function storedCursorOwner(value: string | null): CursorOwner | null {
  return value as CursorOwner | null
}

/** Decide the owner written by each cursor verb. */
export function cursorOwnerAfter(
  verb: CursorOwnerVerb,
  storedSession: string | null,
  callerSession: string | null | undefined,
): CursorOwner | null {
  if (cursorOwnerReplacingVerbs.has(verb)) return storedCursorOwner(callerSession ?? storedSession)
  return storedCursorOwner(storedSession ?? callerSession ?? null)
}

/** Return the owner only when a session-bearing caller is foreign to it. */
export function foreignCursorOwner(
  row: { session_id: string | null },
  callerSession: string | null | undefined,
): string | undefined {
  if (!callerSession || !row.session_id || row.session_id === callerSession) return undefined
  return row.session_id
}

export type OutcomeDecision = { action: 'allow' } | { action: 'refuse'; message: string }

/** Decide whether a supplied close outcome matches the current catalogue step. */
export function decideStepOutcome(
  stepSlug: string,
  allowed: readonly string[] | undefined,
  outcome: string | undefined,
): OutcomeDecision {
  if (!allowed?.length)
    return outcome === undefined
      ? { action: 'allow' }
      : {
          action: 'refuse',
          message: `step "${stepSlug}" declares no outcomes; omit --outcome`,
        }
  if (outcome === undefined)
    return {
      action: 'refuse',
      message: `step "${stepSlug}" requires --outcome <slug>; allowed values: ${allowed.join(', ')}`,
    }
  return allowed.includes(outcome)
    ? { action: 'allow' }
    : {
        action: 'refuse',
        message: `step "${stepSlug}" does not allow outcome "${outcome}"; allowed values: ${allowed.join(', ')}`,
      }
}

const AUTOMATIC_REENTRY_LIMIT = 1
const FIRST_VISIT = 1

type ConditionalStep = {
  slug: string
  when?: WorkflowStepWhen
  endsAt?: Record<string, string>
  reenter?: { to: string; outcome: string }
}
type OutcomeTrailEntry = {
  slug: string
  outcome?: string
  reentered?: { to: string; pass: number }
}

export type ConditionalAdvance = {
  ordinal: number | null
  skipped: Array<
    { ordinal: number } & (
      | { step: ConditionalStep & { when: WorkflowStepWhen }; because?: never }
      | { step: ConditionalStep; because: string }
    )
  >
  reentered?: { to: string; pass: number }
  requireRuling: boolean
}

/** Pass number for a served step: 1 plus re-entries whose target is at or before it. */
export function stepPass(
  trail: readonly OutcomeTrailEntry[],
  steps: readonly { slug: string }[],
  currentOrdinal: number,
): number {
  return (
    1 +
    trail.filter((entry) => {
      if (!entry.reentered) return false
      const toOrdinal = steps.findIndex((step) => step.slug === entry.reentered!.to)
      return toOrdinal >= 0 && toOrdinal <= currentOrdinal
    }).length
  )
}

function forwardAdvance(
  steps: readonly ConditionalStep[],
  trail: readonly OutcomeTrailEntry[],
  nextOrdinal: number,
): Pick<ConditionalAdvance, 'ordinal' | 'skipped'> {
  const skipped: ConditionalAdvance['skipped'] = []
  let ordinal = nextOrdinal
  while (ordinal < steps.length) {
    const step = steps[ordinal]!
    if (!step.when) return { ordinal, skipped }
    const matches = workflowStepConditions(step.when).some((condition) => {
      const recorded = trail.findLast((entry) => entry.slug === condition.step)?.outcome
      return recorded !== undefined && condition.outcome.includes(recorded)
    })
    if (matches) return { ordinal, skipped }
    skipped.push({ ordinal, step: { ...step, when: step.when } })
    ordinal += 1
  }
  return { ordinal: null, skipped }
}

/** Select the successor a pointer may name before the current step's outcome is known. */
function decidePointerAdvance(
  steps: readonly ConditionalStep[],
  trail: readonly OutcomeTrailEntry[],
  currentOrdinal: number,
): Pick<ConditionalAdvance, 'ordinal' | 'skipped'> {
  const immediateOrdinal = currentOrdinal + 1
  const immediate = steps[immediateOrdinal]
  if (
    immediate?.when &&
    workflowStepConditions(immediate.when).some(
      (condition) =>
        trail.findLast((entry) => entry.slug === condition.step)?.outcome === undefined,
    )
  )
    return { ordinal: immediateOrdinal, skipped: [] }
  return forwardAdvance(steps, trail, immediateOrdinal)
}

export function workflowCursorStepSuccessor(
  steps: readonly (ConditionalStep & { title: string })[],
  trail: readonly OutcomeTrailEntry[],
  currentOrdinal: number,
) {
  const advance = decidePointerAdvance(steps, trail, currentOrdinal)
  if (advance.ordinal === null) return null
  const entry = steps[advance.ordinal]!
  return {
    n: advance.ordinal + 1,
    slug: entry.slug,
    title: entry.title,
    ...(entry.when ? { when: entry.when } : {}),
  }
}

function endsAtAdvance(
  steps: readonly ConditionalStep[],
  currentOrdinal: number,
  outcome: string | undefined,
): ConditionalAdvance | undefined {
  const current = steps[currentOrdinal]
  if (!outcome || !current?.endsAt || !Object.hasOwn(current.endsAt, outcome)) return
  const ordinal = steps.findIndex(({ slug }) => slug === current.endsAt![outcome])
  const because = `step ${current.slug} closed with outcome ${outcome}`
  return {
    ordinal,
    skipped: steps.slice(currentOrdinal + 1, ordinal).map((step, index) => ({
      ordinal: currentOrdinal + 1 + index,
      step,
      because,
    })),
    requireRuling: false,
  }
}

/** Select the next ordinal, skips, any re-entry, and whether a ruling floor applies. */
export function decideConditionalAdvance(
  steps: readonly ConditionalStep[],
  trail: readonly OutcomeTrailEntry[],
  currentOrdinal: number,
  outcome: string | undefined,
  automaticHistory = trail,
): ConditionalAdvance {
  const current = steps[currentOrdinal]
  const reenter = current?.reenter
  if (reenter && outcome === reenter.outcome) {
    const toOrdinal = steps.findIndex((step) => step.slug === reenter.to)
    if (toOrdinal >= 0 && toOrdinal < currentOrdinal) {
      const taken = automaticHistory.filter(
        (entry) => entry.slug === current.slug && entry.reentered,
      ).length
      return {
        ordinal: toOrdinal,
        skipped: [],
        reentered: { to: reenter.to, pass: FIRST_VISIT + taken + 1 },
        requireRuling: taken >= AUTOMATIC_REENTRY_LIMIT,
      }
    }
  }
  const ending = endsAtAdvance(steps, currentOrdinal, outcome)
  if (ending) return ending
  const trailWithClose = [...trail, { slug: current?.slug ?? '', ...(outcome ? { outcome } : {}) }]
  return {
    ...forwardAdvance(steps, trailWithClose, currentOrdinal + 1),
    requireRuling: false,
  }
}

/** Decide which stored composition a serve should reuse. */
export function decideCursorCompositionInput(
  cursor: {
    state: CursorState
    args: string
    workflow_version: number
    workflow_version_record_id?: string
    catalogue_version: number
    catalogue_version_record_id?: string
    step_plan?: string | null
  } | null,
  args: Record<string, string>,
  mode: string,
) {
  const startDecision = decideCursorStart(cursor?.state ?? null)
  if (!cursor || startDecision === 'retire')
    return { startDecision, effectiveArgs: args, selection: { mode } }
  return {
    startDecision,
    effectiveArgs: JSON.parse(cursor.args) as Record<string, string>,
    selection: {
      mode,
      version: cursor.workflow_version,
      ...(cursor.workflow_version_record_id
        ? { versionRecordId: cursor.workflow_version_record_id }
        : {}),
      catalogueVersion: cursor.catalogue_version,
      ...(cursor.catalogue_version_record_id
        ? { catalogueVersionRecordId: cursor.catalogue_version_record_id }
        : {}),
      stepPlan: storedStepPlan(cursor.step_plan),
    },
  }
}

export const cursorValue = (
  ordinal: number,
  stepSlug: string,
  state: CursorState,
): CursorValue => ({
  ordinal,
  stepSlug,
  state,
})

/** Decide whether starting a cursor needs a new identity slot. */
export function decideCursorStart(state: CursorState | null): CursorStartDecision {
  if (state && isClosedStageState(state)) return 'retire'
  return state ? 'reuse' : 'insert'
}

/** The cursor state machine. Persistence and wording belong to its adapters. */
export function decideCursorTransition(
  cursor: CursorValue | null,
  request: CursorTransitionRequest,
): CursorTransition {
  if (cursor && isClosedStageState(cursor.state)) return { action: 'refuse', reason: 'state' }
  if (request.kind === 'serve') {
    if (!cursor) {
      return request.ordinal === 0
        ? { action: 'serve', ordinal: 0, slug: request.slug, move: true, resume: false }
        : { action: 'refuse', reason: 'compose-first' }
    }
    if (request.ordinal <= cursor.ordinal)
      return {
        action: 'serve',
        ordinal: cursor.ordinal,
        slug: cursor.stepSlug,
        move: false,
        resume: request.ordinal === cursor.ordinal,
      }
    return { action: 'refuse', reason: 'ahead' }
  }

  if (!cursor) return { action: 'refuse', reason: 'compose-first' }
  if (cursor.ordinal === request.total - 1) return { action: 'finish' }
  return {
    action: 'serve',
    ordinal: cursor.ordinal + 1,
    slug: request.nextSlug!,
    move: true,
    resume: false,
  }
}
