// concern: workflows
/**
 * Decides what happens to one step-copy document. Must not read a database, a file, a process
 * or the clock.
 */

export type StepCopyLink = {
  documentReference: string
  stageRecordId: string
  copiedAt: string
}

export type StepCopyStage = { stepSlugs: readonly string[] } | { unreadable: string }

export type StepCopyFacts = {
  documentId: string
  documentLabel: string | null
  stepSlug: string
  body: string
  link: StepCopyLink | null
  /** The original text's body while the record still holds it. */
  heldBody: string | null
  /** Read only when the original is no longer held. */
  stage: StepCopyStage | null
}

export type StepCopyDecision =
  | { action: 'restore'; stepOrdinal: number }
  | { action: 'remove' }
  | { action: 'keep'; reason: string }

const keep = (reason: string): StepCopyDecision => ({ action: 'keep', reason })

function namesDocument(reference: string, facts: StepCopyFacts): boolean {
  const named = reference.toLowerCase()
  return named === facts.documentId.toLowerCase() || named === facts.documentLabel?.toLowerCase()
}

function restoreDecision(slug: string, stage: StepCopyStage | null): StepCopyDecision {
  if (!stage) return keep('the stage is unreadable: it was not read')
  if ('unreadable' in stage) return keep(`the stage is unreadable: ${stage.unreadable}`)
  const ordinals = stage.stepSlugs.flatMap((step, index) => (step === slug ? [index + 1] : []))
  if (!ordinals.length) return keep(`step ${slug} is not in the stage's workflow definition`)
  if (ordinals.length > 1)
    return keep(
      `step ${slug} is ambiguous: the stage's workflow definition has it at ${ordinals.join(', ')}`,
    )
  return { action: 'restore', stepOrdinal: ordinals[0]! }
}

export function decideStepCopy(facts: StepCopyFacts): StepCopyDecision {
  if (!facts.link) return keep('no link from its workflow text to a document')
  if (!namesDocument(facts.link.documentReference, facts))
    return keep(`the link names a different document, ${facts.link.documentReference}`)
  if (facts.heldBody === null) return restoreDecision(facts.stepSlug, facts.stage)
  return facts.heldBody === facts.body
    ? { action: 'remove' }
    : keep('the record holds a different text under this id')
}
