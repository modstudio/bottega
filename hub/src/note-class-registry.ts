// concern: note classification
/** Holds one definition per defect class code and derives a question version from any live subset. */

import { createHash } from 'node:crypto'
import type { ChoiceQuestion } from '../../shared/typed-question/registry.ts'
import {
  NOTE_CLASS_ID,
  NOTE_CLASS_QUESTION,
  NOTE_CLASS_QUESTION_V4,
  NOTE_CLASS_QUESTIONS,
  noteClassCodes,
} from './typed-question-declarations.ts'

const NONE_CODE = 'none'

/** Definition text for each class code the live pass can ask about; a live class absent here is omitted and named. */
export const NOTE_CLASS_REGISTRY: Readonly<Record<string, string>> = {
  C1: NOTE_CLASS_QUESTION_V4.criteria.C1!,
  C2: NOTE_CLASS_QUESTION_V4.criteria.C2!,
  C4: NOTE_CLASS_QUESTION_V4.criteria.C4!,
  C5: NOTE_CLASS_QUESTION_V4.criteria.C5!,
  C6: NOTE_CLASS_QUESTION_V4.criteria.C6!,
  C7: NOTE_CLASS_QUESTION_V4.criteria.C7!,
  C9: NOTE_CLASS_QUESTION.criteria.C9!,
  C10: 'Board messages that do not reach sessions in time: a board message addressed to a live session is not delivered, or arrives after more than about two minutes, whether the session is idle or busy, so the session acts without it.',
}

export function selectNoteClassQuestion(seedCodes: readonly string[]) {
  const seed = [...seedCodes].sort().join(',')
  return NOTE_CLASS_QUESTIONS.filter(
    (question) => noteClassCodes(question.criteria).join(',') === seed,
  ).reduce<(typeof NOTE_CLASS_QUESTIONS)[number] | undefined>(
    (selected, question) =>
      !selected || question.version > selected.version ? question : selected,
    undefined,
  )
}

/** A positive safe integer of at least 2^47, so it never equals a declared version of 1 to 4. */
export function derivedNoteClassVersion(
  criteria: Readonly<Record<string, string>>,
  instructions: string = NOTE_CLASS_QUESTION_V4.instructions,
): number {
  const pairs = Object.entries(criteria).sort(([left], [right]) => left.localeCompare(right))
  const digest = createHash('sha256')
    .update(JSON.stringify({ instructions, criteria: pairs }))
    .digest()
  const low47 = digest.readUIntBE(0, 6) % 2 ** 47
  return low47 + 2 ** 47
}

export type SeedQuestion = {
  question: ChoiceQuestion | null
  omitted: string[]
}

/** The declared question when the seed matches one exactly, otherwise a question derived from the registry. */
export function noteClassQuestionForSeed(seedCodes: readonly string[]): SeedQuestion {
  const codes = [...new Set(seedCodes)].sort()
  const exact = selectNoteClassQuestion(codes)
  if (exact) return { question: exact, omitted: [] }
  const defined = codes.filter((code) => NOTE_CLASS_REGISTRY[code] !== undefined)
  const omitted = codes.filter((code) => NOTE_CLASS_REGISTRY[code] === undefined)
  if (defined.length === 0) return { question: null, omitted }
  const criteria = {
    ...Object.fromEntries(defined.map((code) => [code, NOTE_CLASS_REGISTRY[code]!])),
    [NONE_CODE]: NOTE_CLASS_QUESTION_V4.criteria[NONE_CODE]!,
  }
  return {
    question: {
      id: NOTE_CLASS_ID,
      version: derivedNoteClassVersion(criteria),
      type: 'choice',
      threshold: NOTE_CLASS_QUESTION_V4.threshold,
      instructions: NOTE_CLASS_QUESTION_V4.instructions,
      criteria,
    },
    omitted,
  }
}
