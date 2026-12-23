// concern: note classification
/** Derives the class question and its version from a seed's own code and definition pairs. */

import { createHash } from 'node:crypto'
import type { ChoiceQuestion } from '../../shared/typed-question/registry.ts'
import { NOTE_CLASS_ID, NOTE_CLASS_QUESTION_V4 } from './typed-question-declarations.ts'

const NONE_CODE = 'none'
const LIVE_NOTE_CLASS_QUESTION_SHELL = {
  threshold: NOTE_CLASS_QUESTION_V4.threshold,
  instructions:
    "The state is one defect note filed against a project's software. Choose the defect class whose definition the note is an instance of. Choose none when no definition fits.",
  none: 'The note is not an instance of any class above.',
} as const

/** A positive safe integer of at least 2^47, so it never equals a declared version of 1 to 4. */
export function derivedNoteClassVersion(
  criteria: Readonly<Record<string, string>>,
  instructions: string = LIVE_NOTE_CLASS_QUESTION_SHELL.instructions,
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
    [NONE_CODE]: LIVE_NOTE_CLASS_QUESTION_SHELL.none,
  }
  return {
    id: NOTE_CLASS_ID,
    version: derivedNoteClassVersion(criteria),
    type: 'choice',
    threshold: LIVE_NOTE_CLASS_QUESTION_SHELL.threshold,
    instructions: LIVE_NOTE_CLASS_QUESTION_SHELL.instructions,
    criteria,
  }
}
