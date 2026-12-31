// concern: tree keep decision
/** Pure policy for trees named by open workflow cursors or live runs. */

import { type MayReleaseDecision, runTreeHolderDecision } from '../lifecycle/may-release.ts'
import {
  holdersForNamers,
  type NamedTreeRule,
  passesNamedTree,
  type RunTreeNamer,
} from '../lifecycle/run-tree-namers.ts'

export const CLOSE_OUT_INTENTS = [
  'terminal',
  'sweep',
  'requested',
  'operator-removal',
  'landed',
  'failed-provision',
] as const

export type CloseOutIntent = (typeof CLOSE_OUT_INTENTS)[number]

/** A cursor namer carries its cli handle, which the observing adapter spells. */
export type TreeNamer = RunTreeNamer

export type TreeKeepDecision =
  | { action: 'proceed' }
  | { action: 'hold'; namers: TreeNamer[] }
  | { action: 'proceed-named'; namers: TreeNamer[] }

export type CloseOutIntentAuthority = {
  namedTree: NamedTreeRule
  issueLease: 'hold' | 'proceed'
  explicitTreeRemoval: boolean
}

/** Total authority table: every new intent must classify cursor, issue-lease and explicit removal authority. */
export function closeOutIntentAuthority(intent: CloseOutIntent): CloseOutIntentAuthority {
  switch (intent) {
    case 'terminal':
    case 'sweep':
    case 'requested':
      return { namedTree: 'hold', issueLease: 'hold', explicitTreeRemoval: false }
    case 'operator-removal':
      return { namedTree: 'proceed', issueLease: 'hold', explicitTreeRemoval: true }
    case 'failed-provision':
      return { namedTree: 'proceed', issueLease: 'proceed', explicitTreeRemoval: true }
    case 'landed':
      return { namedTree: 'landed', issueLease: 'hold', explicitTreeRemoval: true }
  }
}

export function applyIssueLeaseAuthority<T extends { kind: string }>(
  facts: T[],
  authority: CloseOutIntentAuthority['issueLease'],
): T[] {
  return authority === 'hold' ? facts : facts.filter(({ kind }) => kind !== 'issue-lease')
}

export function decideTreeKeep(input: {
  intent: CloseOutIntent
  namers: TreeNamer[]
  landed?: boolean | null
}): TreeKeepDecision {
  const { namedTree, issueLease } = closeOutIntentAuthority(input.intent)
  const namers = applyIssueLeaseAuthority(input.namers, issueLease)
  if (namers.length === 0) return { action: 'proceed' }
  if (passesNamedTree(namedTree, input.landed === true)) {
    const leases = namers.filter(({ kind }) => kind === 'issue-lease')
    if (leases.length) return { action: 'hold', namers: leases }
    return { action: 'proceed-named', namers }
  }
  return { action: 'hold', namers }
}

/**
 * The one answer to "does a cursor or live run keep this tree the terminal run owns": the
 * release decision over the namers' holder facts, or undefined when nothing keeps it.
 */
function namedTreeHolderDecision(
  namers: readonly TreeNamer[],
  terminalOwnerRunId: string | null,
): MayReleaseDecision | undefined {
  return runTreeHolderDecision(holdersForNamers(namers, terminalOwnerRunId))
}

/**
 * What a hold reports: the keep's reason, any extra fact, then the holder's own clearing action.
 * The namers must be non-empty, so a keep is certain; an empty list is a caller defect and throws.
 */
export function heldTreeText(
  namers: readonly TreeNamer[],
  terminalOwnerRunId: string | null = null,
  extra = '',
): string {
  const decision = namedTreeHolderDecision(namers, terminalOwnerRunId)
  if (decision?.kind !== 'keep')
    throw new Error('heldTreeText needs at least one holder that names the tree')
  return `${decision.reason}${extra}; ${decision.remedy}`
}

/** The one wording of a tree a decision keeps: the tree, why, and the action that clears it. */
export function heldDecisionText(
  path: string,
  decision: Extract<MayReleaseDecision, { kind: 'keep' | 'stop' }>,
): string {
  return `${path} is held: ${decision.reason}; to clear: ${decision.remedy}`
}

export type TreeNamingClearState = 'named' | 'cleared' | 'not-cleared' | 'dry-run'

function cursorClaimText(
  namer: Extract<TreeNamer, { kind: 'cursor' }>,
  state: TreeNamingClearState,
): string {
  const cursor = `open ${namer.flow ? 'flow' : 'workflow cursor'} ${namer.number} (${namer.workflow}, ${namer.project})`
  switch (state) {
    case 'named':
      return `${cursor} names this tree`
    case 'cleared':
      return `${cursor} worktree claim was cleared`
    case 'not-cleared':
      return `${cursor} worktree claim could not be cleared`
    case 'dry-run':
      return `${cursor} worktree claim would be cleared`
  }
}

export function treeNamingReleaseReport(
  decision: TreeKeepDecision,
  state: TreeNamingClearState,
): { detail: string; clearedCursorClaims: string[] } | null {
  if (decision.action !== 'proceed-named') return null
  const cursorClaims = decision.namers
    .filter((namer): namer is Extract<TreeNamer, { kind: 'cursor' }> => namer.kind === 'cursor')
    .map((namer) => cursorClaimText(namer, state))
  const liveRuns = decision.namers
    .filter((namer) => namer.kind === 'live-run')
    .map((namer) => `live run ${namer.recordId} named this tree`)
  return {
    detail: [...cursorClaims, ...liveRuns].join('; '),
    clearedCursorClaims: state === 'cleared' ? cursorClaims : [],
  }
}
