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
