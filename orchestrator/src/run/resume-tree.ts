// concern: resume-tree
/**
 * Decides whether continuation can reuse or must rebuild its repository tree.
 * Knows only observed tree and ref facts. Must not read Git, run rows, or project settings.
 */

export type ResumeTreeFacts = {
  rootId: string
  branch: string
  recordedTreeMatches: boolean
  hasCreate: boolean
  branchTip: string | null
  retainedTip: string | null
  recordedTip: string | null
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
      rootId: string
    }
  | { action: 'refuse'; branch: string; tip: null; tipSource: null; rootId: string }

type ResumeTipSource = 'branch ref' | 'retained ref' | 'recorded close-out tip' | null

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
      worktrees.some(
        (worktree) => worktree.branch === branch && worktree.path === cursorTreePath,
      ),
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

/** Select the recoverable tip in descending order of authority. */
export function resumeTreePlan(facts: ResumeTreeFacts): ResumeTreePlan {
  const tip = facts.branchTip ?? facts.retainedTip ?? facts.recordedTip
  const tipSource: ResumeTipSource = facts.branchTip
    ? 'branch ref'
    : facts.retainedTip
      ? 'retained ref'
      : facts.recordedTip
        ? 'recorded close-out tip'
        : null
  if (facts.recordedTreeMatches) {
    return {
      action: 'attach-recorded',
      branch: facts.branch,
      tip,
      tipSource,
      rootId: facts.rootId,
    }
  }
  if (!tip || !tipSource)
    return {
      action: 'refuse',
      branch: facts.branch,
      tip: null,
      tipSource: null,
      rootId: facts.rootId,
    }
  return {
    action: facts.hasCreate ? 'recreate-then-restore' : 'recreate-on-branch',
    branch: facts.branch,
    existingBranch: facts.branch,
    tip,
    tipSource,
    rootId: facts.rootId,
  }
}
