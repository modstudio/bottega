// concern: refusal-override feedback decision
/** Decides whether a recorded pass is a defect observation for its refusal. Knows which passes judge a refusal wrong and that one note stands per code; must not know the note store or read any state. */
import type { OverrideType, RefusalOverrideDisposition } from './refusal-override-vocabulary.ts'

/** What a pass owes the note record: nothing, a new note for its code, or a sighting of the code's note. */
export type FeedbackDecision =
  | { action: 'none' }
  | { action: 'file' }
  | { action: 'sighting'; note: string }

/**
 * Only an agent bypass judged wrong or disproportionate is an observation. The first one files a
 * note and a later one for the same code adds a sighting to the note `existing` names.
 */
export function decideRefusalOverrideFeedback(input: {
  type: OverrideType
  disposition: RefusalOverrideDisposition
  code: string
  existing: { number: string } | null
}): FeedbackDecision {
  if (input.type !== 'bypass' || input.disposition === 'accepted') return { action: 'none' }
  return input.existing === null
    ? { action: 'file' }
    : { action: 'sighting', note: input.existing.number }
}
