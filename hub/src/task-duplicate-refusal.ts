import { refusal } from '../../shared/refusal.ts'
import type { DuplicateCandidate } from './task.ts'

/** Build the duplicate-task refusal shared by local and tracker-backed task creation. */
export const duplicateTaskRefusal = (candidates: readonly DuplicateCandidate[]) =>
  refusal(
    'task.possible-duplicate',
    [
      'possible duplicate tasks:',
      ...candidates.map(
        (candidate) =>
          `${candidate.key} [${candidate.status ?? 'unknown'}] score ${candidate.score.toFixed(3)}  ${candidate.title}`,
      ),
      '',
      'Refusing to create a duplicate. Pass --allow-duplicate "reason" to override.',
    ].join('\n'),
  )
