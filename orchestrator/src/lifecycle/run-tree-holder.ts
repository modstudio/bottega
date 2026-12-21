// concern: lifecycle may-release decision
/** The typed facts that can hold a run tree, and each holder's own clearing action. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'

export type RunTreeHolderFact =
  | { kind: 'cursor-names-tree'; cursorId: string; workflow: string }
  | { kind: 'live-run'; runId: string }
  | { kind: 'terminal-run-owner'; runId: string }
  | { kind: 'cwd-inside'; path: string }
  | { kind: 'multiple-claims'; claimants: readonly string[] }
  | { kind: 'pointer-gone'; work: 'none' | 'uncommitted' | 'archive-unwritable' }
  | { kind: 'unreadable'; what: string }

/** The action that clears this holder, spelled in the project's own verbs. */
export function holderRemedy(fact: RunTreeHolderFact): string {
  switch (fact.kind) {
    case 'cursor-names-tree':
      return `finish the ${fact.workflow} workflow cursor with ${PLATFORM_SLUG} workflow next ${fact.workflow}, or abandon it with ${PLATFORM_SLUG} workflow abandon ${fact.workflow}`
    case 'live-run':
      return `wait for run ${fact.runId} with ${PLATFORM_SLUG} run wait ${fact.runId}, or stop it with ${PLATFORM_SLUG} run stop ${fact.runId}`
    case 'terminal-run-owner':
      return `read run ${fact.runId} with ${PLATFORM_SLUG} run show ${fact.runId}`
    case 'cwd-inside':
      return `change directory out of ${fact.path} and rerun`
    case 'multiple-claims':
      return `list the claims with ${PLATFORM_SLUG} board claim list, then have each claimant (${fact.claimants.join(', ')}) release its own with ${PLATFORM_SLUG} board claim release <id>`
    case 'pointer-gone':
      return fact.work === 'archive-unwritable'
        ? `fix the archive location named by ${PLATFORM_SLUG} machine doctor`
        : 'commit or archive the files the tree still holds'
    case 'unreadable':
      return `run ${PLATFORM_SLUG} machine doctor to read ${fact.what}`
    default: {
      const unreachable: never = fact
      return unreachable
    }
  }
}
