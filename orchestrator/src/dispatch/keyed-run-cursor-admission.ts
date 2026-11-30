// concern: keyed run cursor admission
/** Decides whether cursor evidence admits a keyed or unkeyed run turn. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  type RefusalRemedy,
  refusal,
  renderRefusal,
  uncodedRefusal,
} from '../../../shared/refusal.ts'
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
  rootCursorRecordId?: string | null
  harnessSession: string | null
  heldCursors: readonly KeyedRunCursor[]
  cursor?: number
  overrideReason: string | undefined
  fromOperator: boolean
  overridePersonName: string | null
}

export type KeyedRunCursorAdmission =
  | { kind: 'allow'; binding?: KeyedRunCursorBinding }
  | { kind: 'allow-with-override'; warning: string }
  | { kind: 'refuse'; message: string }

export type OpenKeyedRunCursors = (session: string) => Promise<KeyedRunCursor[]>

export function keyedCursorOption(value: string | undefined): number | undefined {
  if (value === undefined) return undefined
  const cursor = Number(value)
  if (!Number.isInteger(cursor) || cursor < 1)
    throw new Error('--cursor must be a positive integer')
  return cursor
}

const OVERRIDE_OPTION = '--override-unbound'
const OVERRIDE_REMEDY = `${OVERRIDE_OPTION} "<reason>" --from-operator`

const unboundRunRefusal = (condition: string, remedy: RefusalRemedy) =>
  refusal('dispatch.unbound-run', condition, remedy)

const composeRemedy = (project: string | null, key: string): string => {
  const projectName = project ?? '<project>'
  return (
    `for work not yet built, run ${PLATFORM_SLUG} workflow compose plan-task --project ${projectName} --arg key=${key}; ` +
    `to repair a defect, run ${PLATFORM_SLUG} workflow compose fix-defect --project ${projectName} --arg key=${key}; ` +
    `for a built branch, run ${PLATFORM_SLUG} workflow compose ship-task --project ${projectName} --arg key=${key} --arg branch=<branch> --arg worktree=<worktree>`
  )
}

const unkeyedRemedy = (input: Pick<KeyedRunCursorAdmissionInput, 'turn' | 'project'>): string => {
  const project = input.project ?? '<project>'
  return (
    `for work without a task, run ${PLATFORM_SLUG} workflow compose explore --project ${project}; ` +
    composeRemedy(input.project, '<key>') +
    (canOverride(input.turn) ? `; override with ${OVERRIDE_REMEDY}` : '')
  )
}

const canOverride = (turn: KeyedRunTurn): boolean => turn !== 'answer'
const laterTurnRemedy = (
  input: Pick<KeyedRunCursorAdmissionInput, 'turn' | 'key' | 'project'>,
): string =>
  composeRemedy(input.project, input.key!) +
  (canOverride(input.turn) ? `; override with ${OVERRIDE_REMEDY}` : '')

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
    return {
      kind: 'refuse',
      message: renderRefusal(
        uncodedRefusal(refusalReason(refusalKind), {
          kind: 'edit',
          text: `rerun with --cursor <number> naming one of: ${matching.map(({ number }) => number).join(', ')}`,
        }),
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
  if (input.writesRepo) {
    return {
      kind: 'refuse',
      message: renderRefusal(
        unboundRunRefusal(
          `refusing unkeyed run turn because workflow ${admitted.workflowSlug} cursor ${admitted.number} has no task key and this job writes the repository`,
          {
            kind: 'edit',
            text:
              `adopt the task key in place with ${PLATFORM_SLUG} workflow step ${admitted.workflowSlug}${workflowCursorReference(admitted.number, admitted.project).cli} --arg key=<KEY>; ` +
              composeRemedy(input.project, '<key>'),
          },
        ),
      ),
    }
  }
  return selection.admission
}

function decideBoundRootCursor(
  input: KeyedRunCursorAdmissionInput,
): KeyedRunCursorAdmission | null {
  if (!input.rootCursorRecordId) return null
  const heldRoot = input.heldCursors.find(({ recordId }) => recordId === input.rootCursorRecordId)
  if (!heldRoot) return { kind: 'allow' }
  return {
    kind: 'allow',
    binding: { cursorRecordId: heldRoot.recordId, stepSlug: heldRoot.stepSlug },
  }
}

function decideOverride(input: KeyedRunCursorAdmissionInput): KeyedRunCursorAdmission | null {
  if (!canOverride(input.turn) || input.overrideReason === undefined) return null
  const reason = input.overrideReason.trim()
  if (!reason) {
    return {
      kind: 'refuse',
      message: `${OVERRIDE_OPTION} requires a non-empty reason; rerun with ${OVERRIDE_REMEDY}`,
    }
  }
  if (!input.fromOperator) {
    return {
      kind: 'refuse',
      message:
        'refusing unbound run turn override without operator attribution; rerun with ' +
        OVERRIDE_REMEDY,
    }
  }
  return {
    kind: 'allow-with-override',
    warning: `unbound run turn overridden by ${input.overridePersonName ?? 'the user'}: ${reason}`,
  }
}

function decideUnkeyedCursorAdmission(
  input: KeyedRunCursorAdmissionInput,
): KeyedRunCursorAdmission {
  if (!input.harnessSession) {
    return {
      kind: 'refuse',
      message: renderRefusal(
        unboundRunRefusal('refusing unkeyed run turn without a harness session', {
          kind: 'edit',
          text: unkeyedRemedy(input),
        }),
      ),
    }
  }
  if (!input.project) {
    return {
      kind: 'refuse',
      message: renderRefusal(
        unboundRunRefusal(
          `refusing unkeyed run turn because the dispatch location is outside every registered project, so cursor ownership for harness session ${input.harnessSession} cannot be established`,
          { kind: 'edit', text: unkeyedRemedy(input) },
        ),
      ),
    }
  }
  const matching = input.heldCursors.filter(
    (cursor) => cursor.project === input.project && cursor.workflowKey === '',
  )
  if (matching.length) return decideKeylessCursor(input, matching)
  return {
    kind: 'refuse',
    message: renderRefusal(
      unboundRunRefusal(
        `refusing unkeyed run turn because harness session ${input.harnessSession} does not hold an open keyless workflow cursor for project ${input.project}`,
        { kind: 'edit', text: unkeyedRemedy(input) },
      ),
    ),
  }
}

/** Apply cursor ownership and operator-override policy without reaching process or storage. */
export function decideKeyedRunCursorAdmission(
  input: KeyedRunCursorAdmissionInput,
): KeyedRunCursorAdmission {
  if (input.bindingPresent && !input.rootCursorRecordId) {
    return { kind: 'allow' }
  }

  const boundRootDecision = input.cursor === undefined ? decideBoundRootCursor(input) : null
  if (boundRootDecision) return boundRootDecision

  const overrideDecision = decideOverride(input)
  if (overrideDecision) return overrideDecision

  if (!input.key) return decideUnkeyedCursorAdmission(input)

  if (!input.harnessSession) {
    const remedy =
      input.turn === 'start'
        ? `run from a harness session that holds the task's workflow cursor; or override with ${OVERRIDE_REMEDY}`
        : laterTurnRemedy(input)
    return {
      kind: 'refuse',
      message: renderRefusal(
        unboundRunRefusal(
          `refusing keyed run turn for task ${input.key} without a harness session`,
          {
            kind: 'edit',
            text: remedy,
          },
        ),
      ),
    }
  }

  if (!input.project) {
    const remedy =
      input.turn === 'start'
        ? `run the dispatch from inside the project's checkout or pass --repo <project>; override with ${OVERRIDE_REMEDY}`
        : laterTurnRemedy(input)
    return {
      kind: 'refuse',
      message: renderRefusal(
        unboundRunRefusal(
          `refusing keyed run turn because the dispatch location is outside every registered project, so cursor ownership for harness session ${input.harnessSession} and task ${input.key} cannot be established`,
          {
            kind: 'edit',
            text: remedy,
          },
        ),
      ),
    }
  }

  const matching = input.heldCursors.filter(
    (cursor) => cursor.project === input.project && cursor.workflowKey === input.key,
  )
  if (matching.length) return decideMatchingCursor(input, matching)

  return {
    kind: 'refuse',
    message: renderRefusal(
      unboundRunRefusal(
        `refusing keyed run turn because harness session ${input.harnessSession} does not ` +
          `hold an open workflow cursor for project ${input.project} and task ${input.key}`,
        {
          kind: 'edit',
          text: laterTurnRemedy(input),
        },
      ),
    ),
  }
}

/** Gather open cursor evidence through an injected adapter, then apply the admission decision. */
export async function checkKeyedRunCursorAdmission(
  input: Omit<KeyedRunCursorAdmissionInput, 'heldCursors'>,
  readOpenCursors: OpenKeyedRunCursors,
): Promise<KeyedRunCursorAdmission> {
  const decisionWithoutCursors = decideKeyedRunCursorAdmission({ ...input, heldCursors: [] })
  if (
    (input.bindingPresent && !input.rootCursorRecordId) ||
    !input.harnessSession ||
    input.overrideReason !== undefined
  ) {
    return decisionWithoutCursors
  }

  let heldCursors: KeyedRunCursor[]
  try {
    heldCursors = await readOpenCursors(input.harnessSession)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    const unkeyed = !input.key
    return {
      kind: 'refuse',
      message: renderRefusal(
        unboundRunRefusal(
          `refusing ${unkeyed ? 'unkeyed' : 'keyed'} run turn because open workflow cursors for harness session ${input.harnessSession} could not be read: ${reason}`,
          {
            kind: 'edit',
            text:
              `rerun after ${PLATFORM_SLUG} machine doctor; ` +
              (unkeyed
                ? unkeyedRemedy(input)
                : input.turn === 'start'
                  ? `or override with ${OVERRIDE_REMEDY}`
                  : laterTurnRemedy(input)),
          },
        ),
      ),
    }
  }

  return decideKeyedRunCursorAdmission({ ...input, heldCursors })
}
