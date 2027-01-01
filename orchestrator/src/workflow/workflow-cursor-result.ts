// concern: workflows
/** Renders the public result of an already-persisted cursor advance. */

import type { Database } from 'bun:sqlite'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { RecordTaskFlowClient } from '../record/record-api-client-task-flow.ts'
import { isFlowCursor } from './flow-cursor-row.ts'
import { workflowKeyOf as keyOf } from './workflow-cursor-arguments.ts'
import { cursorAutonomy } from './workflow-cursor-autonomy.ts'
import {
  cursorName,
  shellWord,
  userSuppliedWorkflowArguments,
  workflowCursorReference,
} from './workflow-cursor-format.ts'
import {
  type CursorTrailEntry,
  completedWorkflowSummary,
  effectiveClosedSteps,
  isClosedStep,
} from './workflow-cursor-trail.ts'
import {
  type CursorState,
  type decideConditionalAdvance,
  decideCursorStart,
  type decideCursorTransition,
  stepPass,
  workflowCursorStepSuccessor,
} from './workflow-cursor-transition.ts'
import { releasedArguments } from './workflow-owed-arguments.ts'
import { cursorAutonomyLines, renderWorkflowStep, withSelfRuling } from './workflow-render.ts'
import type { WorkflowSelfRulingInput } from './workflow-self-ruling-mutation.ts'
import { storedStepPlan } from './workflow-step-plan.ts'
import { withWorkflowTextFacts } from './workflow-text.ts'
import { type composeWorkflow, getWorkflowStep } from './workflows.ts'

type LiveCursorAutonomy = NonNullable<Parameters<typeof cursorAutonomy>[1]>

type AdvanceRow = {
  id: number
  record_id: string
  workflow_slug: string
  project: string
  mode_slug: string
  workflow_key: string
  workflow_version: number
  workflow_version_record_id: string
  catalogue_version: number
  catalogue_version_record_id: string
  step_plan?: string | null
  args: string
  autonomy: string | null
}

export function refuseInvalidServe(
  decision: ReturnType<typeof decideCursorTransition>,
  row: (AdvanceRow & { ordinal: number; state: string; workflow_key: string }) | null,
  composition: ReturnType<typeof composeWorkflow>,
  slug: string,
  mode: string,
  args: Record<string, string>,
): void {
  if (decision.action !== 'refuse') return
  if (decision.reason === 'compose-first') {
    throw new Error(
      `${cursorName(slug, mode, keyOf(args))} has no cursor; compose the workflow first`,
    )
  }
  if (decision.reason === 'state') {
    throw new Error(
      `${cursorName(slug, mode, row!.workflow_key)} is ${row!.state}; compose it again to start a new run`,
    )
  }
  throw new Error(renderWorkflowCursorRemedy(row!, composition.steps[row!.ordinal]!))
}

export function refuseTerminalCursor(row: {
  workflow_slug: string
  mode_slug: string
  workflow_key: string
  state: CursorState
}): void {
  if (decideCursorStart(row.state) === 'retire')
    throw new Error(
      `${cursorName(row.workflow_slug, row.mode_slug, row.workflow_key)} is ${row.state}`,
    )
}

export function refuseMissingCloseNote(
  note: string | undefined,
  n: number,
  slug: string,
): asserts note is string {
  if (!note?.trim())
    throw new Error(`--note is required: one line saying how step ${n} ${slug}'s floor was met`)
}

export function refuseMissingAbandonReason(reason: string | undefined): asserts reason is string {
  if (!reason?.trim()) throw new Error('--reason is required')
}

function persistedAdvanceRenderFailure(input: {
  row: Pick<AdvanceRow, 'id' | 'workflow_slug' | 'project' | 'mode_slug' | 'args'>
  closed: { n: number; slug: string }
  active: { n: number; slug: string }
  error: unknown
}): Error {
  const { row, closed, active, error } = input
  const carriedArgs = Object.entries(
    userSuppliedWorkflowArguments(JSON.parse(row.args) as Record<string, string>),
  )
    .map(([name, value]) => ` --arg ${shellWord(`${name}=${value}`)}`)
    .join('')
  const fetch =
    `${PLATFORM_SLUG} workflow step ${shellWord(row.workflow_slug)} ${shellWord(active.slug)} ` +
    `--mode ${shellWord(row.mode_slug)}${workflowCursorReference(row.id, row.project).cli}${carriedArgs}`
  const cause = error instanceof Error ? error.message : String(error)
  return new Error(
    `Step ${closed.n} ${closed.slug} closed. Step ${active.n} ${active.slug} is now active.\n` +
      `${cause}\nFetch the now-active step with: ${fetch}`,
  )
}

function persistedAdvanceNoticesError(
  error: unknown,
  notices: readonly (string | null | undefined)[],
): Error {
  const message = error instanceof Error ? error.message : String(error)
  return new Error([message, ...notices].filter(Boolean).join('\n'), { cause: error })
}

export function workflowAdvanceResultText(input: {
  takeoverNotice: string | null
  rendered: string
  taskLinkNotice?: string | null
  keptTextNotice: string
  claimWarning: string | null
}): string {
  return [
    input.takeoverNotice,
    input.rendered,
    input.taskLinkNotice,
    input.keptTextNotice,
    input.claimWarning,
  ]
    .filter(Boolean)
    .join('\n')
}

function renderWorkflowCursorRemedy(
  row: Pick<
    AdvanceRow,
    'id' | 'workflow_slug' | 'project' | 'mode_slug' | 'workflow_key' | 'args'
  > & { ordinal: number },
  active: { n: number; slug: string },
): string {
  const args = Object.entries(
    userSuppliedWorkflowArguments(JSON.parse(row.args) as Record<string, string>),
  )
    .map(([name, value]) => ` --arg ${shellWord(`${name}=${value}`)}`)
    .join('')
  return (
    `${cursorName(row.workflow_slug, row.mode_slug, row.workflow_key)} is at step ${active.n} ${active.slug}; ` +
    `fetch that step, or close it with: ${PLATFORM_SLUG} workflow next ${row.workflow_slug} ` +
    `--mode ${row.mode_slug}${workflowCursorReference(row.id, row.project).cli}${args} --note "<how its floor was met>"`
  )
}

export function projectWorkflowTrail(
  trail: CursorTrailEntry[],
  steps: ReturnType<typeof composeWorkflow>['steps'],
  ordinal: number,
) {
  const flow = trail.filter(isClosedStep)
  return {
    flow,
    ...(trail.some((entry) => 'event' in entry && entry.event === 'returned') ? { trail } : {}),
    pass: stepPass(flow, steps, ordinal),
    next: workflowCursorStepSuccessor(steps, effectiveClosedSteps(trail), ordinal),
  }
}

type AdvanceResultInput = {
  row: AdvanceRow
  composition: ReturnType<typeof composeWorkflow>
  closed: CursorTrailEntry[]
  advance: ReturnType<typeof decideConditionalAdvance>
  slug: string
  project: string
  mode: string
  selfRuling?: WorkflowSelfRulingInput
  d: Database
  client?: RecordTaskFlowClient
  live?: LiveCursorAutonomy
}

export async function renderWorkflowAdvanceResult(input: AdvanceResultInput): Promise<string> {
  const { row, composition, closed, advance, slug, mode, selfRuling } = input
  if (advance.ordinal === null) {
    const result = withSelfRuling(
      completedWorkflowSummary(cursorName(slug, mode, row.workflow_key, true), closed),
      selfRuling,
    )
    const autonomyLines = cursorAutonomyLines(composition)
    return autonomyLines.length ? `${autonomyLines.join('\n')}\n${result}` : result
  }
  const served = await serveWorkflowAdvanceStep(input, advance.ordinal)
  return withSelfRuling(renderWorkflowStep(served), selfRuling)
}

export async function serveWorkflowAdvanceStep(
  input: Omit<AdvanceResultInput, 'advance'>,
  ordinal: number,
) {
  const { row, composition, closed, slug, project, mode, d, client, live } = input
  const next = composition.steps[ordinal]!
  return {
    ...(await withWorkflowTextFacts(
      await getWorkflowStep(
        slug,
        project,
        next.slug,
        composition.arguments,
        d,
        {
          mode,
          version: row.workflow_version,
          versionRecordId: row.workflow_version_record_id,
          catalogueVersion: row.catalogue_version,
          catalogueVersionRecordId: row.catalogue_version_record_id,
          stepPlan: storedStepPlan(row.step_plan),
          flowClosed: isFlowCursor(row) ? closed.filter(isClosedStep) : undefined,
        },
        cursorAutonomy(row, live),
        composition.cursorBinding,
        releasedArguments(closed),
      ),
      row.record_id,
      d,
      client,
      isFlowCursor(row) ? row : undefined,
    )),
    cursor: row.id,
    ...projectWorkflowTrail(closed, composition.steps, ordinal),
  }
}

export async function renderPersistedWorkflowAdvanceResult(
  input: Parameters<typeof renderWorkflowAdvanceResult>[0] & {
    closedStep: { n: number; slug: string }
    notices?: readonly (string | null | undefined)[]
  },
): Promise<string> {
  try {
    return await renderWorkflowAdvanceResult(input)
  } catch (error) {
    if (input.advance.ordinal === null) throw error
    const active = input.composition.steps[input.advance.ordinal]!
    throw persistedAdvanceNoticesError(
      persistedAdvanceRenderFailure({
        row: input.row,
        closed: input.closedStep,
        active,
        error,
      }),
      input.notices ?? [],
    )
  }
}
