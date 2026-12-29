import type { NoulQuestion } from '../../../shared/typed-question/registry.ts'
import type { BacktestSourceName } from './backtest-source-name.ts'

/** Asks whether two independent review findings identify the same defect. */
/** The subject kind of a pair of review findings, live and in a backtest. */
export const FINDING_PAIR_SUBJECT_KIND = 'finding-pair'

/** One subject per unordered pair of findings, live, ruled and reported. */
export function findingPairSubjectRef(firstFindingId: string, secondFindingId: string): string {
  return [firstFindingId, secondFindingId].sort((a, b) => a.localeCompare(b)).join(':')
}

export function parseFindingPairSubjectRef(subjectRef: string): [string, string] | null {
  const [firstId, secondId, ...rest] = subjectRef.split(':')
  return firstId && secondId && !rest.length ? [firstId, secondId] : null
}

export const FINDING_DUPLICATE_QUESTION = {
  id: 'finding_duplicate',
  version: 1,
  type: 'noul',
  threshold: 0.8,
  backtest: 'finding-pairs',
  instructions:
    'These are two findings from independent code reviews of the same change. Judge whether they report the same underlying defect, so that one fix resolves both.',
} as const satisfies NoulQuestion & { backtest: BacktestSourceName }
