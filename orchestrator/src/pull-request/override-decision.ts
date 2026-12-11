// concern: pull-request-override-decision
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { refusal, renderRefusal } from '../../../shared/refusal.ts'
import { overrideRemedy } from '../refusal-override/refusal-override-policy.ts'
import type { OverrideType } from '../refusal-override/refusal-override-vocabulary.ts'
import {
  type CeilingTriageFacts,
  ceilingWaivableGaps,
} from '../review-funnel/review-funnel-admission-evidence.ts'

export type TriageOverrideAttribution = 'operator' | 'architect-ceiling'

export type TriageOverrideDecision =
  | { kind: 'none' }
  | {
      kind: 'accept'
      attribution: TriageOverrideAttribution
      missingLenses: string[]
    }
  | { kind: 'refuse'; reason: string }

type TriageOverrideInput = {
  /** The type of the override the entry carries for the triage refusal; null or absent when none. */
  requestedType?: OverrideType | null
  /** The reason `pr override` records; it passes through no entry. */
  overrideReason?: string
  fromOperator?: boolean
  commandName: string
  reviewBudget?: { atCeiling: boolean; roundsUsed: number; ceiling: number }
  triage?: CeilingTriageFacts
}

function decideCeilingRuling(input: TriageOverrideInput): TriageOverrideDecision {
  if (!input.triage) {
    return { kind: 'refuse', reason: 'refusing architect ceiling ruling without triage facts' }
  }
  if (!input.reviewBudget) {
    return {
      kind: 'refuse',
      reason: 'refusing architect ceiling ruling without review round budget facts',
    }
  }
  const waivable = ceilingWaivableGaps(input.triage)
  if (!waivable.waivable) {
    switch (waivable.blocker) {
      case 'complete':
        return {
          kind: 'refuse',
          reason: 'refusing architect ceiling ruling because triage is complete',
        }
      case 'unfinished-reviews':
        return {
          kind: 'refuse',
          reason:
            'refusing architect ceiling ruling while reviews are unfinished; cleared by: ' +
            input.triage.unfinishedReviewNumbers
              .map((number) => `${input.commandName} review complete ${number}`)
              .join('; '),
        }
      case 'undisposed-findings':
        return {
          kind: 'refuse',
          reason:
            'refusing architect ceiling ruling while findings are undisposed; cleared by: ' +
            input.triage.undisposedFindings
              .map(
                ({ reviewNumber, ordinal }) =>
                  `${input.commandName} review triage ${reviewNumber} ${ordinal} <disposition>`,
              )
              .join('; '),
        }
      case 'non-lens-gap':
        return {
          kind: 'refuse',
          reason:
            'refusing architect ceiling ruling because triage has remaining non-lens gaps: ' +
            input.triage.nonLensGaps.join(', '),
        }
      case 'no-missing-lenses':
        return {
          kind: 'refuse',
          reason: 'refusing architect ceiling ruling because no missing lens coverage remains',
        }
    }
  }
  if (!input.reviewBudget.atCeiling) {
    return {
      kind: 'refuse',
      reason: renderRefusal(
        refusal(
          'pull-request.ceiling-ruling-before-ceiling',
          'refusing architect ceiling ruling before the review round ceiling is reached; rounds used ' +
            `${input.reviewBudget.roundsUsed}/${input.reviewBudget.ceiling}`,
          {
            kind: 'edit',
            text: `run the round named by \`${input.commandName} review tier <branch>\`; or ask the user and ${overrideRemedy('pull-request.triage-incomplete').text}`,
          },
        ),
      ),
    }
  }
  return {
    kind: 'accept',
    attribution: 'architect-ceiling',
    missingLenses: waivable.missingLenses,
  }
}

/**
 * Decide the admission override a command asked for from review-budget facts without reaching
 * process or storage. The entry's request type decides `pr create`; `pr override` decides by reason.
 */
export function decideTriageOverride(input: TriageOverrideInput): TriageOverrideDecision {
  if (input.requestedType === 'bypass') return decideCeilingRuling(input)
  if (input.requestedType === 'user')
    return { kind: 'accept', attribution: 'operator', missingLenses: [] }
  if (input.overrideReason === undefined) return { kind: 'none' }
  if (!input.overrideReason.trim())
    return { kind: 'refuse', reason: '--reason requires a non-empty reason' }
  if (!input.fromOperator) {
    return {
      kind: 'refuse',
      reason: renderRefusal(
        refusal(
          'pull-request.override-without-operator',
          'refusing triage override without operator attribution; pr override needs --from-operator',
          {
            kind: 'edit',
            text: `rerun ${PLATFORM_SLUG} pr override --reason "<reason>" --from-operator, or pass the refusal through the entry: ${overrideRemedy('pull-request.triage-incomplete').text}`,
          },
        ),
      ),
    }
  }
  return { kind: 'accept', attribution: 'operator', missingLenses: [] }
}
