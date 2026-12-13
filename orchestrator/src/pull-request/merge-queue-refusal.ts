import { type Refusal, refusal } from '../../../shared/refusal.ts'
import type { MergeQueueStep } from './merge-queue-decision.ts'

/** Names the unmet condition of a merge-queue refusal that carries no source. */
export function sourcelessMergeRefusal(
  action: Extract<MergeQueueStep['action'], { action: 'refuse' }>,
  condition: string,
): Refusal {
  const remedy = { kind: 'edit', text: action.remedy } as const
  switch (action.kind) {
    case 'closed-unmerged':
      return refusal('pull-request.merge-closed-unmerged', condition, remedy)
    case 'queue-state-unknown':
      return refusal('pull-request.merge-queue-state-unknown', condition, remedy)
    case 'queue-timeout':
      return refusal('pull-request.merge-queue-timeout', condition, remedy)
    case 'repository-unresolved':
      return refusal('pull-request.merge-repository-unresolved', condition, remedy)
    case 'landing-unconfirmed':
      return refusal('pull-request.merge-landing-unconfirmed', condition, remedy)
    case 'commit-unpublished':
      return refusal('pull-request.merge-commit-unpublished', condition, remedy)
    case 'dequeue-unconfirmed':
    case undefined:
      throw new Error('this merge-queue refusal is rendered by its source arm')
  }
}

/** The merge GitHub's branch policy blocks, with the condition and the step that clears it. */
export function mergePolicyBlockedRefusal(decision: {
  condition: string
  remedy: string
}): Refusal {
  return refusal('pull-request.merge-policy-blocked', `refusing merge: ${decision.condition}`, {
    kind: 'edit',
    text: decision.remedy,
  })
}

/** The merge a pull request's conflicts with the landing branch block. */
export function mergeConflictsRefusal(input: {
  url: string
  landingBranch: string
  rebaseRemedy: string
}): Refusal {
  return refusal(
    'pull-request.merge-conflicts',
    `refusing merge: ${input.url} conflicts with ${input.landingBranch}`,
    { kind: 'edit', text: input.rebaseRemedy },
  )
}
