// concern: lifecycle may-release decision
/** The typed facts that can hold a run tree, how each is judged, and each holder's own vocabulary. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'

export type RunTreeHolderFact =
  | {
      kind: 'cursor-names-tree'
      cursorId: string
      workflow: string
      /** The cli cursor handle, as workflowCursorReference(...).cli spells it, supplied by the caller. */
      reference: string
    }
  | { kind: 'live-run'; runId: string }
  | { kind: 'terminal-run-owner'; runId: string }
  | { kind: 'cwd-inside'; path: string }
  | { kind: 'multiple-claims'; claimants: readonly string[] }
  | { kind: 'pointer-gone'; work: 'none' }
  | { kind: 'pointer-gone'; work: 'uncommitted'; files: number }
  | { kind: 'pointer-gone'; work: 'archive-unwritable'; archivePath: string }
  | { kind: 'unreadable'; what: string }

export type HolderRole = 'stops' | 'keeps' | 'archives-when-clear' | 'never-keeps'

/**
 * How each kind is judged. Keys are in precedence order, first match wins, so a kind with no
 * entry here is a type error rather than a silent release.
 */
const HOLDER_ROLE: Record<RunTreeHolderFact['kind'], HolderRole> = {
  unreadable: 'stops',
  'live-run': 'keeps',
  'cursor-names-tree': 'keeps',
  'cwd-inside': 'keeps',
  'multiple-claims': 'keeps',
  'pointer-gone': 'archives-when-clear',
  'terminal-run-owner': 'never-keeps',
}

export const HOLDER_PRECEDENCE = Object.keys(HOLDER_ROLE) as RunTreeHolderFact['kind'][]

export function holderRole(kind: RunTreeHolderFact['kind']): HolderRole {
  return HOLDER_ROLE[kind]
}

/** Names the holder and its id or path. */
export function holderReason(fact: RunTreeHolderFact): string {
  switch (fact.kind) {
    case 'cursor-names-tree':
      return `${fact.workflow} workflow cursor ${fact.cursorId} names this tree`
    case 'live-run':
      return `run ${fact.runId} is live on this tree`
    case 'terminal-run-owner':
      return `run ${fact.runId} owns this tree`
    case 'cwd-inside':
      return `a process working directory is inside ${fact.path}`
    case 'multiple-claims':
      return `${fact.claimants.length} claims hold this tree: ${fact.claimants.join(', ')}`
    case 'pointer-gone':
      return fact.work === 'archive-unwritable'
        ? `the tree pointer is gone and the archive path ${fact.archivePath} is not writable`
        : fact.work === 'uncommitted'
          ? `the tree pointer is gone and the tree holds ${fact.files} uncommitted file${fact.files === 1 ? '' : 's'}`
          : 'the tree pointer is gone with no work to keep'
    case 'unreadable':
      return `could not observe ${fact.what}`
    default: {
      const unreachable: never = fact
      return unreachable
    }
  }
}

/** The action that clears this holder, spelled in the project's own verbs. */
export function holderRemedy(fact: RunTreeHolderFact): string {
  switch (fact.kind) {
    case 'cursor-names-tree':
      return `finish the cursor with ${PLATFORM_SLUG} workflow next${fact.reference}, or abandon it with ${PLATFORM_SLUG} workflow abandon${fact.reference}`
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
        ? `make ${fact.archivePath} writable and rerun`
        : 'commit or archive the files the tree still holds'
    case 'unreadable':
      return `fix what keeps ${fact.what} from being read, then repeat the close-out that observes it`
    default: {
      const unreachable: never = fact
      return unreachable
    }
  }
}
