// concern: typed-question-declarations
/** Declares every hub-owned typed-question version retained for reports and backtests. */

import type { ChoiceQuestion } from '../../shared/typed-question/registry.ts'
import { NOTE_DUPLICATE_QUESTION } from './note-duplicate-question.ts'

export const NOTE_CLASS_ID = 'note_class'
export const NOTE_CLASS_SUBJECT_KIND = 'note'

const NOTE_CLASS_QUESTION_V1: ChoiceQuestion = {
  id: NOTE_CLASS_ID,
  version: 1,
  type: 'choice',
  threshold: 0.5,
  instructions:
    'The state is one defect note filed against a developer tool. Choose the defect class whose definition the note is an instance of. Choose none when no definition fits.',
  criteria: {
    C1: 'Unbounded calls: a call to a process, network service or lock that has no deadline, so a hang stalls its caller.',
    C2: 'Shared state changed and reported as success: a verb changes shared state, partly or fully, and then reports success or a misleading failure.',
    C4: 'Vendor failure classified by message wording: a vendor failure is classified by matching its message text rather than a structured signal.',
    C5: 'Reviews or gates that pass without their inputs: a review, gate or floor reports a pass although the input it judges was missing or unreadable.',
    C6: "Local store write contention: writes to hub.db or orchestrator.db are refused as 'database is locked' by another writer.",
    C7: 'Calls that take seconds on a small dataset: a CLI or API call takes seconds or minutes on a dataset of a few thousand rows.',
    none: 'The note is not an instance of any class above.',
  },
}

const { none: NOTE_CLASS_NONE, ...NOTE_CLASS_V1_CRITERIA } = NOTE_CLASS_QUESTION_V1.criteria

// note_class v2 is based on the retained v1 declaration.
export const NOTE_CLASS_QUESTION: ChoiceQuestion = {
  ...NOTE_CLASS_QUESTION_V1,
  version: 2,
  criteria: {
    ...NOTE_CLASS_V1_CRITERIA,
    C9: 'Merge verbs that fail after the merge landed: after GitHub has merged a pull request, the merge verb still exits nonzero or refuses, so a rerun repeats or contradicts work already done.',
    none: NOTE_CLASS_NONE!,
  },
}

export const NOTE_CLASS_QUESTION_V3: ChoiceQuestion = {
  ...NOTE_CLASS_QUESTION_V1,
  version: 3,
  criteria: {
    C1: NOTE_CLASS_QUESTION_V1.criteria.C1!,
    C2: 'Shared state changed and reported as success: a verb writes shared state (a record, file, branch or remote resource), partly or fully, and then reports success, or reports a failure that hides the write. A refusal that changes nothing, or a step that assumes the wrong lifecycle state, is not this class.',
    C4: NOTE_CLASS_QUESTION_V1.criteria.C4!,
    C5: NOTE_CLASS_QUESTION_V1.criteria.C5!,
    C6: NOTE_CLASS_QUESTION_V1.criteria.C6!,
    C7: NOTE_CLASS_QUESTION_V1.criteria.C7!,
    C10: 'Lifecycle steps out of step: a workflow step or verb assumes a tree, run, cursor, merge or release state that the lifecycle it drives has already moved past, or never reaches, so it refuses, loops or stalls.',
    C11: 'One fact in two places: a rule, vocabulary, name list or contract is defined in two or more places that drift apart, so one copy goes stale and nothing flags it.',
    C12: 'Routing to an agent that cannot do the job: routing keeps sending a job to an agent that has failed at it, is unauthenticated, or is not declared for it, without skipping it or failing over.',
    C13: 'Refusal with the wrong cause or remedy: a refusal or error names the wrong cause, or a remedy that does not clear it, so the caller follows it and stays blocked.',
    none: NOTE_CLASS_QUESTION_V1.criteria.none!,
  },
}

export const NOTE_CLASS_QUESTION_V4: ChoiceQuestion = {
  ...NOTE_CLASS_QUESTION_V3,
  version: 4,
  criteria: {
    ...NOTE_CLASS_QUESTION_V3.criteria,
    C1: 'Unbounded calls: code calls a process, network service or lock with no deadline at all, so when the callee hangs, the caller waits indefinitely. A call that is only slow, a timeout that did fire, or a process that outlives its owner is not this class.',
    C2: 'Shared state changed and reported as success: a verb writes shared state (a record, file, branch or remote resource), partly or fully, and then reports success, or reports a failure that hides the write; the note shows both the write and the misleading report. A wrong exit code or message where nothing was written, a missing verb or writer, a refusal that changes nothing, or a step that assumes the wrong lifecycle state is not this class.',
    C10: "Lifecycle steps out of step: one workflow step or verb acts on a tree, run, cursor, merge or release state that another lifecycle step has already moved past, or never reaches, so following the lifecycle as written refuses, loops or stalls. A refusal whose cause or remedy is wrong (C13), a missing verb, a claim or resource that outlives its owner, or one verb's wrong output is not this class.",
  },
}

export const NOTE_CLASS_ACCEPT_CONFIDENCE = 0.8
export type NoteClassAcceptPolicy = Readonly<Record<number, Readonly<Record<string, number>>>>
export const NOTE_CLASS_ACCEPT_POLICY: NoteClassAcceptPolicy = {}

export function noteClassCodes(criteria: Readonly<Record<string, string>>): string[] {
  return Object.keys(criteria)
    .filter((code) => code !== 'none')
    .sort()
}

export const TYPED_QUESTION_DECLARATIONS = [
  NOTE_DUPLICATE_QUESTION,
  NOTE_CLASS_QUESTION_V1,
  NOTE_CLASS_QUESTION,
  NOTE_CLASS_QUESTION_V3,
  NOTE_CLASS_QUESTION_V4,
] as const

export const NOTE_CLASS_QUESTIONS = TYPED_QUESTION_DECLARATIONS.filter(
  (question): question is ChoiceQuestion =>
    question.id === NOTE_CLASS_ID && question.type === 'choice',
)
