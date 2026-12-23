// concern: note classification
/** Derives the class question and its version from a seed's own code and definition pairs. */

import { createHash } from 'node:crypto'
import type { ChoiceQuestion } from '../../shared/typed-question/registry.ts'
import { NOTE_CLASS_ID, NOTE_CLASS_QUESTION_V4 } from './typed-question-declarations.ts'

const NONE_CODE = 'none'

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

/** The question for exactly the classes a seed holds; null when the seed holds none. */
export function noteClassQuestionForSeed(
  seed: readonly { code: string; definition: string }[],
): ChoiceQuestion | null {
  const byCode = new Map(seed.map(({ code, definition }) => [code, definition]))
  if (byCode.size === 0) return null
  const criteria = {
    ...Object.fromEntries([...byCode].sort(([left], [right]) => left.localeCompare(right))),
    [NONE_CODE]: NOTE_CLASS_QUESTION_V4.criteria[NONE_CODE]!,
  }
  return {
    id: NOTE_CLASS_ID,
    version: derivedNoteClassVersion(criteria),
    type: 'choice',
    threshold: NOTE_CLASS_QUESTION_V4.threshold,
    instructions: NOTE_CLASS_QUESTION_V4.instructions,
    criteria,
  }
}
