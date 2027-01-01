// concern: keyed run cursor admission
/** Decides whether cursor evidence admits a keyed or unkeyed run turn. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { refusal, renderRefusal } from '../../../shared/refusal.ts'
import { overrideRemedy } from '../refusal-override/refusal-override-policy.ts'
import { workComposeCommand } from '../workflow/work-phase.ts'
import { workflowCursorReference } from '../workflow/workflow-cursor-format.ts'

export type KeyedRunTurn = 'start' | 'continue' | 'answer' | 'retry'

type KeyedRunCursor = {
  recordId: string
  number: number
  project: string
  workflowSlug: string
  workflowKey: string
  stepSlug: string
  updatedAt: string
}

type KeyedRunCursorBinding = { cursorRecordId: string; stepSlug: string }

export type KeyedRunCursorAdmissionInput = {
  turn: KeyedRunTurn
  key: string | undefined
  project: string | null
  bindingPresent: boolean
  writesRepo: boolean
  flowsOn?: boolean
  rootCursorRecordId?: string | null
  harnessSession: string | null
  heldCursors: readonly KeyedRunCursor[]
  cursor?: number
  /** The recorded fact that this session already passed the keyed refusal for this task. */
  carriedPass: boolean
}

export type KeyedRunCursorAdmission =
  | { kind: 'allow'; binding?: KeyedRunCursorBinding }
  | { kind: 'allow-with-override'; warning: string }
  | { kind: 'refuse'; message: string; unbound?: true }

/** What an unbound-run pass is recorded against: the task key, or the project when the turn is unkeyed. */
export type UnboundPassSubject = { kind: 'task' | 'project'; id: string }

/** Passes one unbound refusal through the override entry; returns the run warning when it passed. */
export type PassUnboundRun = (subject: UnboundPassSubject) => string | null

export function unboundPassSubject(
  input: Pick<KeyedRunCursorAdmissionInput, 'key' | 'project'>,
): UnboundPassSubject {
  return input.key
    ? { kind: 'task', id: input.key }
    : { kind: 'project', id: input.project ?? 'unknown' }
}

export type OpenKeyedRunCursors = (session: string) => Promise<KeyedRunCursor[]>

export function keyedCursorOption(value: string | undefined): number | undefined {
  if (value === undefined) return undefined
  const cursor = Number(value)
  if (!Number.isInteger(cursor) || cursor < 1)
    throw new Error('--cursor must be a positive integer')
  return cursor
}

const unboundRunRefusal = (condition: string, remedy: string, offerOverride: boolean) =>
  refusal('dispatch.unbound-run', condition, {
    kind: 'edit',
    text: offerOverride ? `${remedy}; or ${overrideRemedy('dispatch.unbound-run').text}` : remedy,
  })

const composeRemedy = (project: string | null, key: string, flowsOn?: boolean): string => {
  const projectName = project ?? '<project>'
  if (flowsOn) {
    return (
      `run ${workComposeCommand(projectName, 'feature', key)}; ` +
      `for a defect, run ${workComposeCommand(projectName, 'fix', key)}; ` +
      `for an epic, run ${workComposeCommand(projectName, 'epic', key)}`
    )
  }
  return (
    `for work not yet built, run ${PLATFORM_SLUG} workflow compose plan-task --project ${projectName} --arg key=${key}; ` +
    `to repair a defect, run ${PLATFORM_SLUG} workflow compose fix-defect --project ${projectName} --arg key=${key}; ` +
    `for a built branch, run ${PLATFORM_SLUG} workflow compose ship-task --project ${projectName} --arg key=${key} --arg branch=<branch> --arg worktree=<worktree>`
  )
}

const unkeyedRemedy = (
  input: Pick<KeyedRunCursorAdmissionInput, 'project' | 'flowsOn'>,
): string => {
  const project = input.project ?? '<project>'
  const explore = input.flowsOn
    ? workComposeCommand(project, 'explore')
    : `${PLATFORM_SLUG} workflow compose explore --project ${project}`
  return (
    `for work without a task, run ${explore}; ` +
    composeRemedy(input.project, '<key>', input.flowsOn)
  )
}

/** An unbound-run refusal (keyed or unkeyed) the override entry can pass; the answer verb only carries a pass, so it offers none. */
const keyedRefusal = (
  input: Pick<KeyedRunCursorAdmissionInput, 'turn'>,
  condition: string,
  remedy: string,
): KeyedRunCursorAdmission => ({
  kind: 'refuse',
  unbound: true,
  message: renderRefusal(unboundRunRefusal(condition, remedy, canOverride(input.turn))),
})

const canOverride = (turn: KeyedRunTurn): boolean => turn !== 'answer'
const laterTurnRemedy = (
  input: Pick<KeyedRunCursorAdmissionInput, 'key' | 'project' | 'flowsOn'>,
): string => composeRemedy(input.project, input.key!, input.flowsOn)

function selectHeldCursor(
  input: KeyedRunCursorAdmissionInput,
  matching: readonly KeyedRunCursor[],
  ambiguity: 'refuse' | 'latest',
  refusalReason: (kind: 'ambiguous' | 'not-held') => string,
):
  | { kind: 'selected'; cursor: KeyedRunCursor; admission: KeyedRunCursorAdmission }
  | { kind: 'refuse'; message: string } {
  let admitted: KeyedRunCursor | undefined
  let refusalKind: 'ambiguous' | 'not-held' = 'not-held'
  if (input.cursor !== undefined) {
    admitted = matching.find(({ number }) => number === input.cursor)
  } else if (ambiguity === 'refuse' && matching.length > 1) {
    refusalKind = 'ambiguous'
  } else if (ambiguity === 'latest') {
    admitted = matching.toSorted(
      (left, right) => right.updatedAt.localeCompare(left.updatedAt) || right.number - left.number,
    )[0]
  } else {
    admitted = matching[0]
  }
  if (!admitted) {
    const reason = refusalReason(refusalKind)
    const remedy = {
      kind: 'edit' as const,
      text: `rerun with --cursor <number> naming one of: ${matching.map(({ number }) => number).join(', ')}`,
    }
    return {
      kind: 'refuse',
      message: renderRefusal(
        refusalKind === 'ambiguous'
          ? refusal('dispatch.cursor-ambiguous', reason, remedy)
          : refusal('dispatch.cursor-not-held', reason, remedy),
      ),
    }
  }
  return {
    kind: 'selected',
    cursor: admitted,
    admission: {
      kind: 'allow',
      binding: { cursorRecordId: admitted.recordId, stepSlug: admitted.stepSlug },
    },
  }
}

function decideMatchingCursor(
  input: KeyedRunCursorAdmissionInput,
  matching: readonly KeyedRunCursor[],
): KeyedRunCursorAdmission {
  const selection = selectHeldCursor(input, matching, 'refuse', (kind) =>
    kind === 'ambiguous'
      ? `refusing keyed run turn because harness session ${input.harnessSession} holds more than one open workflow cursor for project ${input.project} and task ${input.key}`
      : `refusing keyed run turn because cursor ${input.cursor} is not an open workflow cursor held by harness session ${input.harnessSession} for project ${input.project} and task ${input.key}`,
  )
  return selection.kind === 'selected' ? selection.admission : selection
}

function decideKeylessCursor(
  input: KeyedRunCursorAdmissionInput,
  matching: readonly KeyedRunCursor[],
): KeyedRunCursorAdmission {
  const selection = selectHeldCursor(
    input,
    matching,
    'latest',
    () =>
      `refusing unkeyed run turn because cursor ${input.cursor} is not an open keyless workflow cursor held by harness session ${input.harnessSession} for project ${input.project}`,
  )
  if (selection.kind === 'refuse') return selection
  const admitted = selection.cursor
  if (input.writesRepo)
    return refuseTasklessWriter(
      `refusing unkeyed run turn because workflow ${admitted.workflowSlug} cursor ${admitted.number} has no task key and this job writes the repository`,
      `run ${PLATFORM_SLUG} workflow task <KEY>; or adopt the task key in place with ${PLATFORM_SLUG} workflow step ${admitted.workflowSlug}${workflowCursorReference(admitted.number, admitted.project).cli} --arg key=<KEY>; ` +
        composeRemedy(input.project, '<key>', input.flowsOn),
    )
  return selection.admission
}

function refuseTasklessWriter(condition: string, remedy: string): KeyedRunCursorAdmission {
  return {
    kind: 'refuse',
    message: renderRefusal(
      refusal('dispatch.flow-task-required', condition, { kind: 'edit', text: remedy }),
    ),
  }
}

function decideBoundRootCursor(
  input: KeyedRunCursorAdmissionInput,
): KeyedRunCursorAdmission | null {
  if (!input.rootCursorRecordId) return null
  const heldRoot = input.heldCursors.find(({ recordId }) => recordId === input.rootCursorRecordId)
  if (!heldRoot) return { kind: 'allow' }
  if (input.writesRepo && !heldRoot.workflowKey)
    return refuseTasklessWriter(
      'the bound flow has no task and this job writes the repository',
      `run ${PLATFORM_SLUG} workflow task <KEY>`,
    )
  return {
    kind: 'allow',
    binding: { cursorRecordId: heldRoot.recordId, stepSlug: heldRoot.stepSlug },
  }
}

function decideUnkeyedCursorAdmission(
  input: KeyedRunCursorAdmissionInput,
): KeyedRunCursorAdmission {
  if (input.flowsOn && input.writesRepo)
    return refuseTasklessWriter(
      'this job writes the repository and needs a task',
      composeRemedy(input.project, '<key>', true),
    )
  if (!input.harnessSession)
    return keyedRefusal(
      input,
      'refusing unkeyed run turn without a harness session',
      unkeyedRemedy(input),
    )
  if (!input.project)
    return keyedRefusal(
      input,
      `refusing unkeyed run turn because the dispatch location is outside every registered project, so cursor ownership for harness session ${input.harnessSession} cannot be established`,
      unkeyedRemedy(input),
    )
  const matching = input.heldCursors.filter(
    (cursor) => cursor.project === input.project && cursor.workflowKey === '',
  )
  if (matching.length) return decideKeylessCursor(input, matching)
  return keyedRefusal(
    input,
    `refusing unkeyed run turn because harness session ${input.harnessSession} does not hold an open keyless workflow cursor for project ${input.project}`,
    unkeyedRemedy(input),
  )
}

/** Admits a later turn of a chain whose start passed the keyed refusal, when this session holds that pass. */
function withCarriedPass(
  decision: KeyedRunCursorAdmission,
  input: Pick<KeyedRunCursorAdmissionInput, 'turn' | 'carriedPass'>,
): KeyedRunCursorAdmission {
  return decision.kind === 'refuse' &&
    decision.unbound &&
    input.turn !== 'start' &&
    input.carriedPass
    ? { kind: 'allow' }
    : decision
}

/** Apply cursor ownership and the carried override pass without reaching process or storage. */
export function decideKeyedRunCursorAdmission(
  input: KeyedRunCursorAdmissionInput,
): KeyedRunCursorAdmission {
  const scoped = input.harnessSession ? input : { ...input, flowsOn: false }
  return withCarriedPass(decideCursorOwnership(scoped), scoped)
}

function decideCursorOwnership(input: KeyedRunCursorAdmissionInput): KeyedRunCursorAdmission {
  if (input.bindingPresent && !input.rootCursorRecordId) {
    if (input.writesRepo && !input.key)
      return refuseTasklessWriter(
        'the bound flow has no task and this job writes the repository',
        `run ${PLATFORM_SLUG} workflow task <KEY>`,
      )
    return { kind: 'allow' }
  }

  const boundRootDecision = input.cursor === undefined ? decideBoundRootCursor(input) : null
  if (boundRootDecision) return boundRootDecision

  if (!input.key) return decideUnkeyedCursorAdmission(input)

  if (!input.harnessSession) {
    return keyedRefusal(
      input,
      `refusing keyed run turn for task ${input.key} without a harness session`,
      input.turn === 'start'
        ? `run from a harness session that holds the task's workflow cursor`
        : laterTurnRemedy(input),
    )
  }

  if (!input.project) {
    return keyedRefusal(
      input,
      `refusing keyed run turn because the dispatch location is outside every registered project, so cursor ownership for harness session ${input.harnessSession} and task ${input.key} cannot be established`,
      input.turn === 'start'
        ? `run the dispatch from inside the project's checkout or pass --repo <project>`
        : laterTurnRemedy(input),
    )
  }

  const matching = input.heldCursors.filter(
    (cursor) => cursor.project === input.project && cursor.workflowKey === input.key,
  )
  if (matching.length) return decideMatchingCursor(input, matching)

  return keyedRefusal(
    input,
    `refusing keyed run turn because harness session ${input.harnessSession} does not ` +
      `hold an open workflow cursor for project ${input.project} and task ${input.key}`,
    laterTurnRemedy(input),
  )
}

/** The run warning a passed keyed refusal leaves, naming the code, the ruling and the entry. */
export function unboundPassWarning(facts: {
  type: string
  reason: string
  rulingId: string | null
}): string {
  return `unbound run turn passed through the override entry (dispatch.unbound-run, ${facts.type} override, ruling ${facts.rulingId ?? 'none'}): ${facts.reason}`
}

/** Passes a keyed refusal through the injected entry when the turn may carry one. */
function withPass(
  decision: KeyedRunCursorAdmission,
  input: Pick<KeyedRunCursorAdmissionInput, 'turn' | 'key' | 'project'>,
  pass: PassUnboundRun | undefined,
): KeyedRunCursorAdmission {
  if (decision.kind !== 'refuse' || !decision.unbound || !canOverride(input.turn)) return decision
  const warning = pass?.(unboundPassSubject(input)) ?? null
  return warning === null ? decision : { kind: 'allow-with-override', warning }
}

/** Gather open cursor evidence through an injected adapter, then apply the admission decision. */
export async function checkKeyedRunCursorAdmission(
  input: Omit<KeyedRunCursorAdmissionInput, 'heldCursors'>,
  readOpenCursors: OpenKeyedRunCursors,
  pass?: PassUnboundRun,
): Promise<KeyedRunCursorAdmission> {
  const decide = (heldCursors: KeyedRunCursor[]) =>
    withPass(decideKeyedRunCursorAdmission({ ...input, heldCursors }), input, pass)
  if ((input.bindingPresent && !input.rootCursorRecordId) || !input.harnessSession)
    return decide([])

  let heldCursors: KeyedRunCursor[]
  try {
    heldCursors = await readOpenCursors(input.harnessSession)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    const unreadable = `refusing ${input.key ? 'keyed' : 'unkeyed'} run turn because open workflow cursors for harness session ${input.harnessSession} could not be read: ${reason}`
    const doctor = `rerun after ${PLATFORM_SLUG} machine doctor; `
    const unread = keyedRefusal(
      input,
      unreadable,
      doctor +
        (!input.key
          ? unkeyedRemedy(input)
          : input.turn === 'start'
            ? composeRemedy(input.project, input.key, input.flowsOn)
            : laterTurnRemedy(input)),
    )
    return withPass(withCarriedPass(unread, input), input, pass)
  }

  return decide(heldCursors)
}
