// concern: resume-tree
/**
 * Decides whether continuation can reuse or must rebuild its repository tree.
 * Knows only observed tree and ref facts. Must not read Git, run rows, or project settings.
 */

import { shellQuote } from '../../../shared/shell-quote.ts'

export type PushedTip =
  | { source: 'absent'; tip: null }
  | { source: 'fresh'; tip: string }
  | { source: 'last-fetched'; tip: string | null }

export type TipRelation = 'same' | 'pushed-ahead' | 'candidate-ahead' | 'diverged'

export type ResumeTreeFacts = {
  rootId: string
  branch: string
  recordedTreeMatches: boolean
  commandTemplate: boolean
  branchTip: string | null
  retainedTip: string | null
  recordedTip: string | null
  pushed: PushedTip
  pushedRelation: TipRelation | null
  candidateCommitterDate: number | null
  pushedCommitterDate: number | null
  retryCommand: string
}

export type ResumeTreePlan =
  | {
      action: 'attach-recorded'
      branch: string
      tip: string | null
      tipSource: ResumeTipSource
      rootId: string
    }
  | {
      action: 'attach-cursor-tree'
      branch: string
      path: string
      tip: string | null
      tipSource: ResumeTipSource
      rootId: string
    }
  | {
      action: 'recreate-on-branch' | 'recreate-then-restore'
      branch: string
      existingBranch: string
      tip: string
      tipSource: Exclude<ResumeTipSource, null>
      advance?: { from: string; retryCommand: string }
      notice?: string
      rootId: string
    }
  | {
      action: 'refuse'
      branch: string
      tip: null
      tipSource: null
      rootId: string
      reason?: string
      notice?: string
    }

type ResumeTipSource =
  | 'branch ref'
  | 'retained ref'
  | 'recorded close-out tip'
  | 'pushed tip'
  | null

export type ContinuationBranchPlan = {
  branch: string | null
  tip: string | null
  source: 'latest turn branch' | 'root retained branch' | 'latest recorded branch' | 'none'
}

export type ResumeCreationLifecycle = 'command-template' | 'recipe' | 'built-in-git'

export type ResumeCreationOptions = {
  baseRef: string | undefined
  existingBranch: string | undefined
  existingBranchTip: string | undefined
  useCreateTool: boolean
}

export type ContinuationBranchAvailability =
  | { action: 'continue' }
  | { action: 'use-cursor-tree'; path: string }
  | { action: 'refuse'; holdingPath: string }

export type CursorTreeCandidate = {
  path: string
  cleanliness: 'clean' | 'dirty' | 'unknown'
}

/** Turn a cursor-tree availability ruling into the corresponding attachment plan. */
export function cursorTreeResumePlan(input: {
  availability: ContinuationBranchAvailability
  branch: string
  branchTip: string | null
  rootId: string
}): Extract<ResumeTreePlan, { action: 'attach-cursor-tree' }> | null {
  if (input.availability.action !== 'use-cursor-tree') return null
  return {
    action: 'attach-cursor-tree',
    branch: input.branch,
    path: input.availability.path,
    tip: input.branchTip,
    tipSource: input.branchTip ? 'branch ref' : null,
    rootId: input.rootId,
  }
}

export type WorktreeCheckout = { path: string; branch: string | null }

/** Decide whether the named cursor tree is the checkout suppressing ordinary attachment. */
export function cursorTreeHoldsBranch(
  branch: string,
  worktrees: readonly WorktreeCheckout[],
  cursorTreePath: string | null,
): boolean {
  return Boolean(
    cursorTreePath &&
      worktrees.some((worktree) => worktree.branch === branch && worktree.path === cursorTreePath),
  )
}

/** Parse Git's stable worktree inventory into the facts the decision consumes. */
export function parseWorktreeList(porcelain: string): WorktreeCheckout[] {
  const worktrees: WorktreeCheckout[] = []
  let current: WorktreeCheckout | null = null
  for (const line of porcelain.split('\n')) {
    if (line.startsWith('worktree ')) {
      if (current) worktrees.push(current)
      current = { path: line.slice('worktree '.length), branch: null }
    } else if (current && line.startsWith('branch refs/heads/')) {
      current.branch = line.slice('branch refs/heads/'.length)
    }
  }
  if (current) worktrees.push(current)
  return worktrees
}

/** Refuse a branch held anywhere except the chain's own recorded checkout. */
export function continuationBranchAvailability(
  branch: string,
  recordedTreePath: string | null,
  worktrees: readonly WorktreeCheckout[],
  chainTreePaths: readonly string[] = [],
  cursorTree: CursorTreeCandidate | null = null,
): ContinuationBranchAvailability {
  const chainPaths = new Set(chainTreePaths)
  const holders = worktrees.filter(
    (worktree) =>
      worktree.branch === branch &&
      worktree.path !== recordedTreePath &&
      (!chainPaths.has(worktree.path) || worktree.path === cursorTree?.path),
  )
  if (!holders.length) return { action: 'continue' }
  if (
    holders.length === 1 &&
    cursorTree?.cleanliness === 'clean' &&
    holders[0]!.path === cursorTree.path
  ) {
    return { action: 'use-cursor-tree', path: cursorTree.path }
  }
  return { action: 'refuse', holdingPath: holders[0]!.path }
}

/** Keep command-owned branch creation; recipes and Git recreate the conversation branch. */
export function resumeCreationOptions(
  plan:
    | Extract<ResumeTreePlan, { action: 'recreate-on-branch' | 'recreate-then-restore' }>
    | undefined,
  lifecycle: ResumeCreationLifecycle,
): ResumeCreationOptions {
  if (!plan)
    return {
      baseRef: undefined,
      existingBranch: undefined,
      existingBranchTip: undefined,
      useCreateTool: lifecycle !== 'built-in-git',
    }
  if (lifecycle === 'command-template') {
    return {
      baseRef: plan.tip,
      existingBranch: undefined,
      existingBranchTip: undefined,
      useCreateTool: true,
    }
  }
  return {
    baseRef: undefined,
    existingBranch: plan.existingBranch,
    existingBranchTip: plan.tip,
    useCreateTool: lifecycle === 'recipe',
  }
}

/** Prefer the latest turn's live branch, then preserve the prior fallback order. */
export function continuationBranchPlan(input: {
  latestBranch: string | null
  latestBranchTip: string | null
  rootBranch: string | null
}): ContinuationBranchPlan {
  if (input.latestBranch && input.latestBranchTip) {
    return {
      branch: input.latestBranch,
      tip: input.latestBranchTip,
      source: 'latest turn branch',
    }
  }
  if (input.rootBranch)
    return { branch: input.rootBranch, tip: null, source: 'root retained branch' }
  if (input.latestBranch)
    return { branch: input.latestBranch, tip: null, source: 'latest recorded branch' }
  return { branch: null, tip: null, source: 'none' }
}

type CandidateTips = Pick<ResumeTreeFacts, 'branchTip' | 'retainedTip' | 'recordedTip'>

export function resumeTipCandidate(facts: CandidateTips) {
  if (facts.branchTip) return { tip: facts.branchTip, source: 'branch ref' as const }
  if (facts.retainedTip) return { tip: facts.retainedTip, source: 'retained ref' as const }
  if (facts.recordedTip)
    return { tip: facts.recordedTip, source: 'recorded close-out tip' as const }
  return { tip: null, source: null }
}

export function resumeOriginNotice(branch: string, pushed: PushedTip): string | undefined {
  if (pushed.source !== 'last-fetched') return undefined
  return pushed.tip
    ? `could not refresh origin/${branch}; using last fetched tip ${pushed.tip}`
    : `could not refresh origin/${branch}; no last fetched tip is available`
}

function divergedRefusal(
  facts: ResumeTreeFacts,
  snapshot: string,
  source: Exclude<ResumeTipSource, null>,
  pushed: string,
): string {
  const branch = /^[a-zA-Z0-9_./-]+$/.test(facts.branch) ? facts.branch : shellQuote(facts.branch)
  return (
    `branch ${facts.branch} has diverged: ${source} ${snapshot}, pushed tip ${pushed}. ` +
    `In the main checkout run git branch ${branch} ${snapshot} or git branch ${branch} ${pushed}, ` +
    `then run ${facts.retryCommand} again`
  )
}

function recreate(
  facts: ResumeTreeFacts,
  tip: string,
  tipSource: Exclude<ResumeTipSource, null>,
  details: { advanceFrom?: string; notice?: string } = {},
): ResumeTreePlan {
  const notice = [resumeOriginNotice(facts.branch, facts.pushed), details.notice]
    .filter(Boolean)
    .join('. ')
  return {
    action: facts.commandTemplate ? 'recreate-then-restore' : 'recreate-on-branch',
    rootId: facts.rootId,
    branch: facts.branch,
    existingBranch: facts.branch,
    tip,
    tipSource,
    ...(details.advanceFrom
      ? { advance: { from: details.advanceFrom, retryCommand: facts.retryCommand } }
      : {}),
    ...(notice ? { notice } : {}),
  }
}

function refuse(facts: ResumeTreeFacts, reason?: string): ResumeTreePlan {
  const notice = resumeOriginNotice(facts.branch, facts.pushed)
  return {
    action: 'refuse',
    rootId: facts.rootId,
    branch: facts.branch,
    tip: null,
    tipSource: null,
    ...(reason ? { reason } : {}),
    ...(notice ? { notice } : {}),
  }
}

function recreateFromLocal(facts: ResumeTreeFacts, local: string): ResumeTreePlan {
  const pushed = facts.pushed.tip
  if (pushed && facts.pushedRelation === 'pushed-ahead')
    return recreate(facts, pushed, 'pushed tip', { advanceFrom: local })
  const notice =
    pushed && facts.pushedRelation === 'diverged'
      ? `keeping local branch ${facts.branch}; it diverges from pushed tip ${pushed}`
      : undefined
  return recreate(facts, local, 'branch ref', { notice })
}

function pushedIsNewer(facts: ResumeTreeFacts): boolean {
  const { pushedCommitterDate, candidateCommitterDate } = facts
  return (
    pushedCommitterDate !== null &&
    candidateCommitterDate !== null &&
    pushedCommitterDate > candidateCommitterDate
  )
}

/** Choose a recoverable tip from observations supplied by the caller. */
export function resumeTreePlan(facts: ResumeTreeFacts): ResumeTreePlan {
  const snapshot = resumeTipCandidate(facts)
  if (facts.recordedTreeMatches) {
    return {
      action: 'attach-recorded',
      rootId: facts.rootId,
      branch: facts.branch,
      tip: snapshot.tip,
      tipSource: snapshot.source,
    }
  }
  if (facts.branchTip) return recreateFromLocal(facts, facts.branchTip)
  const pushed = facts.pushed.tip
  if (pushed && snapshot.tip && snapshot.source && facts.pushedRelation === 'diverged') {
    return pushedIsNewer(facts)
      ? recreate(facts, pushed, 'pushed tip', {
          notice: `pushed tip ${pushed} does not include ${snapshot.source} ${snapshot.tip}`,
        })
      : refuse(facts, divergedRefusal(facts, snapshot.tip, snapshot.source, pushed))
  }
  if (pushed && facts.pushedRelation !== 'candidate-ahead' && facts.pushedRelation !== 'same')
    return recreate(facts, pushed, 'pushed tip')
  return snapshot.tip && snapshot.source
    ? recreate(facts, snapshot.tip, snapshot.source)
    : refuse(facts)
}
