// concern: lifecycle may-release decision
/** The typed facts that can hold a run tree, how each is judged, and each holder's own vocabulary. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { shellQuote } from '../../../shared/shell-quote.ts'
import { isSyntheticLifecycleJob } from '../run/synthetic-lifecycle-job.ts'

export type RunTreeHolderFact =
  | {
      kind: 'cursor-names-tree'
      cursorId: string
      workflow: string
      /** The cli cursor handle, as workflowCursorReference(...).cli spells it, supplied by the caller. */
      reference: string
      flow?: true
    }
  | { kind: 'live-run'; runId: string }
  | { kind: 'issue-lease'; key: string; process: string }
  | { kind: 'terminal-run-owner'; runId: string }
  | { kind: 'cwd-inside'; path: string }
  | { kind: 'multiple-claims'; claimants: readonly string[] }
  | {
      kind: 'pointer-gone'
      work: 'none' | 'uncommitted' | 'unreadable'
      files?: number
      reason: string
      expired: boolean
      expiresAt: string
      archiveNow: boolean
    }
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
  'issue-lease': 'keeps',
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
      return `${fact.workflow} ${fact.flow ? 'flow' : 'workflow cursor'} ${fact.cursorId} names this tree`
    case 'live-run':
      return `run ${fact.runId} is live on this tree`
    case 'issue-lease':
      return `issue ${fact.key} is held by ${fact.process}`
    case 'terminal-run-owner':
      return `run ${fact.runId} owns this tree`
    case 'cwd-inside':
      return `a process working directory is inside ${fact.path}`
    case 'multiple-claims':
      return `${fact.claimants.length} claims hold this tree: ${fact.claimants.join(', ')}`
    case 'pointer-gone':
      return `${fact.reason}; expires ${fact.expiresAt}`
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
      return `finish the ${fact.flow ? 'flow' : 'cursor'} with ${PLATFORM_SLUG} workflow next${fact.reference}, or abandon it with ${PLATFORM_SLUG} workflow abandon${fact.reference}`
    case 'live-run':
      return `wait for run ${fact.runId} with ${PLATFORM_SLUG} run wait ${fact.runId}, or stop it with ${PLATFORM_SLUG} run stop ${fact.runId}`
    case 'issue-lease':
      return `wait for the coordinator to finish checking issue ${fact.key}`
    case 'terminal-run-owner':
      return `read run ${fact.runId} with ${PLATFORM_SLUG} run show ${fact.runId}`
    case 'cwd-inside':
      return `change directory out of ${fact.path} and rerun`
    case 'multiple-claims':
      return `list the claims with ${PLATFORM_SLUG} board claim list, then have each claimant (${fact.claimants.join(', ')}) release its own with ${PLATFORM_SLUG} board claim release <id>`
    case 'pointer-gone':
      return fact.expired || fact.archiveNow
        ? 'repeat close-out to archive the tree'
        : `wait until ${fact.expiresAt}, or commit or archive the files the tree still holds`
    case 'unreadable':
      return `fix what keeps ${fact.what} from being read, then repeat the close-out that observes it`
    default: {
      const unreachable: never = fact
      return unreachable
    }
  }
}

export function guardedTreeReleaseCommand(
  path: string,
  owner: { recordId: string; job: string } | null,
  acceptsTreeRemove: boolean,
): string | null {
  if (owner && !isSyntheticLifecycleJob(owner.job))
    return `${PLATFORM_SLUG} run close-out ${owner.recordId}`
  const argument = /^[\w./-]+$/.test(path) ? path : shellQuote(path)
  return acceptsTreeRemove ? `${PLATFORM_SLUG} tree remove ${argument}` : null
}

export function guardedRemovalRemedy(accepted: boolean, path: string): string {
  const command = guardedTreeReleaseCommand(path, null, accepted)
  return command ? `; request a guarded release with ${command}` : ''
}
