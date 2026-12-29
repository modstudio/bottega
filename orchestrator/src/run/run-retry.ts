// concern: run-retry
/** Decides retry conversation/tree reuse and renders the previous-attempt handoff. */

export type RetryBranchTipRelation = 'missing' | 'recorded' | 'descendant' | 'diverged'

export type RetryConversationDecision =
  | { action: 'regular-retry' }
  | { action: 'continue' }
  | { action: 'needs-writing-workspace' }

export type RetryPathDecision =
  | { action: 'regular-retry' }
  | { action: 'continue' }
  | { action: 'reuse-tree' }
  | { action: 'open-tree' }
  | { action: 'refuse-live-owner' }
  | { action: 'refuse-branch'; relation: 'missing' | 'diverged' }

export function decideRetryConversation(input: {
  writesRepo: boolean
  rulingsPresent: boolean
  agentChanged: boolean
  neverStarted?: boolean
}): RetryConversationDecision {
  if (input.neverStarted) return { action: 'regular-retry' }
  if (!input.writesRepo) return { action: 'regular-retry' }
  if (!input.rulingsPresent && !input.agentChanged) return { action: 'continue' }
  return { action: 'needs-writing-workspace' }
}

export function retryConversationPath(
  writesRepo: boolean,
  rulingsPresent: boolean,
  agent: string | undefined,
  originalAgent: string,
  neverStarted: boolean,
): RetryConversationDecision {
  return decideRetryConversation({
    writesRepo,
    rulingsPresent,
    agentChanged: agent !== undefined && agent !== originalAgent,
    neverStarted,
  })
}

export function retryTarget(agent: string | undefined): string {
  return agent ? ` on ${agent}` : ' through a fresh route'
}

export function retryTransport(
  agentChanged: boolean,
  retryAgent: string,
  turns: Array<{ agent: string; transport: 'cli' | 'acp' | null }>,
): 'cli' | 'acp' | undefined {
  if (agentChanged) return undefined
  // A turn that ended before its transport was recorded says nothing; look past it.
  return turns.find((turn) => turn.agent === retryAgent && turn.transport)?.transport ?? undefined
}

export function decideWritingRetryWorkspace(input: {
  treeExists: boolean
  treeLive: boolean
  branchTipRelation: RetryBranchTipRelation
  pushedTipRecoversBranch: boolean
}): RetryPathDecision {
  const relation = input.branchTipRelation
  if (!input.pushedTipRecoversBranch && (relation === 'missing' || relation === 'diverged')) {
    return { action: 'refuse-branch', relation }
  }
  if (input.treeLive) return { action: 'refuse-live-owner' }
  return input.treeExists ? { action: 'reuse-tree' } : { action: 'open-tree' }
}

export type AtomicRetryReuseDecision = { action: 'reuse' } | { action: 'refuse'; reason: string }

export type ContinuationInstruction = {
  turnId: string
  at: string
  instructions: string
}

function renderContinuationInstructions(instructions: ContinuationInstruction[]): string | null {
  if (!instructions.length) return null
  return [
    'INSTRUCTIONS GIVEN SINCE THE ORIGINAL SPEC',
    '',
    ...instructions.flatMap((instruction, index) => [
      ...(index ? [''] : []),
      `Turn ${instruction.turnId} at ${instruction.at}:`,
      instruction.instructions,
    ]),
  ].join('\n')
}

export function renderCheckpointContinuationPrompt(input: {
  checkpointContext: string
  originalSpec: string
  continuationInstructions: ContinuationInstruction[]
  message: string | undefined
}): string {
  return [
    input.checkpointContext,
    input.originalSpec,
    renderContinuationInstructions(input.continuationInstructions),
    input.message,
  ]
    .filter((part): part is string => Boolean(part))
    .join('\n\n')
}

/** Pure post-lock decision: all facts must still describe the validated retained tree. */
export function atomicRetryReuseDecision(input: {
  pathExists: boolean
  actualBranch: string | null
  expectedBranch: string
  actualHead: string | null
  validatedTip: string
}): AtomicRetryReuseDecision {
  if (!input.pathExists) return { action: 'refuse', reason: 'worktree path no longer exists' }
  if (input.actualBranch !== input.expectedBranch)
    return {
      action: 'refuse',
      reason: `worktree moved from branch ${input.expectedBranch} to ${input.actualBranch ?? '(detached)'}`,
    }
  if (input.actualHead !== input.validatedTip)
    return {
      action: 'refuse',
      reason: `worktree HEAD moved from ${input.validatedTip} to ${input.actualHead ?? '(unresolved)'}`,
    }
  return { action: 'reuse' }
}

export function renderWritingRetryPrompt(input: {
  originalSpec: string
  continuationInstructions: ContinuationInstruction[]
  rulings: string | null
  commit: string
  taskPointer: string | null
}): string {
  const continuationInstructions = renderContinuationInstructions(input.continuationInstructions)
  const previousAttempt = [
    'PREVIOUS ATTEMPT',
    '',
    `This worktree already holds a previous attempt's work at ${input.commit}.`,
    input.taskPointer ? `Last completed item: ${input.taskPointer}` : null,
    'Continue from there rather than restart.',
  ]
    .filter((line): line is string => line !== null)
    .join('\n')
  return [input.originalSpec, continuationInstructions, input.rulings, previousAttempt]
    .filter((section): section is string => Boolean(section))
    .join('\n\n---\n\n')
}

export function previousAttemptTaskPointer(input: {
  checkpoint: string | null
  latestScratch: string | null
  rootScratch: string | null
}): string | null {
  return input.checkpoint ?? input.latestScratch ?? input.rootScratch
}
