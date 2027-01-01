// concern: lifecycle-contract
/** Pure hosted lifecycle records, enumerations, and transition rulings. */

import { z } from 'zod'
import type { LifecycleStage, LifecycleStageStatus } from './lifecycle-stages.ts'
import type { TenantPrincipal } from './record/tenant.ts'

export const lifecycleIdSchema = z.string().uuid()

export const LIFECYCLE_CHANGE_OUTCOMES = ['done', 'abandoned', 'landed-stage-failed'] as const
type LifecycleChangeOutcome = (typeof LIFECYCLE_CHANGE_OUTCOMES)[number]

export const LIFECYCLE_RESOURCE_KINDS = ['tree', 'database', 'ports', 'compose', 'service'] as const
type LifecycleResourceKind = (typeof LIFECYCLE_RESOURCE_KINDS)[number]
export const LIFECYCLE_RESOURCE_DESIRES = ['present', 'released'] as const
type LifecycleResourceDesired = (typeof LIFECYCLE_RESOURCE_DESIRES)[number]
export const LIFECYCLE_RESOURCE_OBSERVATIONS = ['present', 'absent', 'unknown'] as const
type LifecycleResourceObserved = (typeof LIFECYCLE_RESOURCE_OBSERVATIONS)[number]
export const LIFECYCLE_CLAIM_HOLDER_KINDS = ['attempt', 'session', 'process'] as const
type LifecycleClaimHolderKind = (typeof LIFECYCLE_CLAIM_HOLDER_KINDS)[number]

export const LIFECYCLE_FLOW_KINDS = ['feature', 'fix', 'epic', 'operation'] as const
type LifecycleFlowKind = (typeof LIFECYCLE_FLOW_KINDS)[number]
export type LifecycleFlowOpen = {
  projectId: string
  session: string
  machine: string
  compose?: boolean
}
export type LifecycleFlowFence = { id: string; session: string; epoch: number }
export type LifecycleFlowAssign = LifecycleFlowFence & {
  taskKey: string
  kind: LifecycleFlowKind
  move?: Omit<LifecycleFlowMove, 'session' | 'epoch' | 'round' | 'pin'> &
    Required<Pick<LifecycleFlowMove, 'expect' | 'close' | 'open'>> & {
      pin: LifecycleFlowPin & { mode: LifecycleFlowKind }
    }
}
export type LifecycleFlowResult = LifecycleChangeOpenResult | { kind: 'fenced' }
export type LifecycleChangeOpenResult =
  | { kind: 'ok'; change: LifecycleChangeRecord }
  | { kind: 'task-has-flow'; number: number }

export type LifecycleTenant = { url: string } & TenantPrincipal
export type LifecycleChangeRecord = {
  id: string
  projectId: string
  taskKey: string | null
  number: number | null
  kind: LifecycleFlowKind | null
  currentAt: string | null
  attempt: number
  mode: string
  currentStage: LifecycleStage | null
  outcome: LifecycleChangeOutcome | null
  ownerSession: string | null
  ownerMachine: string | null
  leaseUntil: string | null
  epoch: number
  createdAt: string
  updatedAt: string
}

export type KeyedLifecycleChangeRecord = LifecycleChangeRecord & { taskKey: string }

export const LIFECYCLE_CLOSE_OUTCOMES = ['done', 'abandoned'] as const
export type LifecycleCloseOutcome = (typeof LIFECYCLE_CLOSE_OUTCOMES)[number]

export type LifecycleCloseWrite = {
  session: string
  epoch: number
  outcome: LifecycleCloseOutcome
}

export type LifecycleCloseResult =
  | { kind: 'ok' }
  | { kind: 'not-found' }
  | { kind: 'fenced'; taskKey: string }
  | { kind: 'resources-left'; taskKey: string; resources: string[] }
  | { kind: 'different-outcome'; taskKey: string; outcome: LifecycleChangeOutcome }

export type RecordedChangeBranches = ReadonlyMap<LifecycleChangeRecord['id'], string | null>

export type LifecycleAttemptRecord = {
  id: string
  changeId: string
  stage: LifecycleStage
  step?: string | null
  attempt: number
  status: LifecycleStageStatus
  epoch: number
  outputs: unknown
  error: string | null
  remedy: string | null
  idempotencyKey: string | null
  waitName: string | null
  waitPayload: unknown
  startedAt: string | null
  endedAt: string | null
  createdAt: string
  updatedAt: string
}

export type LifecycleStageFailureCount = { stage: LifecycleStage; failed: number }

export const LIFECYCLE_STAGE_FAILURE_WINDOW_DAYS = 90
const LIFECYCLE_STAGE_FAILURE_CLOCK_ALLOWANCE_MS = 5 * 60 * 1000

export function lifecycleStageFailureWindowAllowed(since: number, now: number): boolean {
  return (
    since >=
    now -
      LIFECYCLE_STAGE_FAILURE_WINDOW_DAYS * 24 * 60 * 60 * 1000 -
      LIFECYCLE_STAGE_FAILURE_CLOCK_ALLOWANCE_MS
  )
}

export type LifecycleAttemptWrite = {
  changeId: string
  session: string
  epoch: number
  stage: LifecycleStage
  step?: string | null
  attempt: number
  status: LifecycleStageStatus
  outputs?: unknown
  error?: string | null
  remedy?: string | null
  idempotencyKey?: string | null
  waitName?: string | null
  waitPayload?: unknown
  startedAt?: string | null
  endedAt?: string | null
}

export type LifecycleResourceRecord = {
  id: string
  changeId: string
  parentId: string | null
  name: string | null
  machine: string
  kind: LifecycleResourceKind
  path: string | null
  branch: string | null
  desired: LifecycleResourceDesired
  observed: LifecycleResourceObserved
  observedAt: string | null
  epoch: number
  undo: unknown
  createdAt: string
  updatedAt: string
}

export type LifecycleResourceIntentWrite = {
  changeId: string
  session: string
  epoch: number
  machine: string
  kind: LifecycleResourceKind
  parentId?: string | null
  name?: string | null
  path?: string | null
  branch?: string | null
  desired: LifecycleResourceDesired
  observed: LifecycleResourceObserved
  undo?: unknown
}

export type LifecycleResourceObservationWrite = {
  id: string
  session: string
  epoch: number
  machine: string
  observed: LifecycleResourceObserved
  desired?: LifecycleResourceDesired
  undo?: unknown
  renameBranch?: { from: string; to: string }
}

export type LifecycleClaimRecord = {
  id: string
  resourceId: string
  holderKind: LifecycleClaimHolderKind
  holderId: string
  machine: string
  liveUntil: string | null
  createdAt: string
  clearedAt: string | null
}

export type LifecycleClaimTake = {
  resourceId: string
  holderKind: LifecycleClaimHolderKind
  holderId: string
  machine: string
  liveUntil?: string | null
}

export type LifecycleClaimClear = { id: string; machine: string }

const ATTEMPT_TRANSITIONS: Readonly<Record<LifecycleStageStatus, readonly LifecycleStageStatus[]>> =
  {
    pending: ['running', 'waiting', 'skipped'],
    running: ['waiting', 'done', 'failed'],
    waiting: ['running', 'failed'],
    done: ['compensated'],
    failed: ['compensated'],
    skipped: [],
    compensated: [],
  }

export function attemptTransitionAllowed(
  from: LifecycleStageStatus,
  to: LifecycleStageStatus,
): boolean {
  return ATTEMPT_TRANSITIONS[from].includes(to)
}

/** A pinned change's workflow steps are written only by a flow move. */
export function lifecycleStepNeedsMove(
  pinned: boolean,
  step: string | null | undefined,
  storedStep: unknown,
): boolean {
  return pinned && (step != null || storedStep != null)
}

export function lifecycleAttemptHasRequiredTask(taskKey: string | null, stage: LifecycleStage) {
  return taskKey !== null || stage === 'explore'
}

export function numberedFlowBranch(number: number, changeId: string): string {
  return `flow-${number}-orch-${changeId}`
}

type FlowPinIdentity = Pick<LifecycleFlowPosition['change'], 'number' | 'workflowVersionId'>

export function isPinnedFlow(
  change: FlowPinIdentity,
): change is FlowPinIdentity & { number: number; workflowVersionId: string } {
  return change.number !== null && change.workflowVersionId !== null
}

export function isTasklessFlowProvision(
  change: Pick<LifecycleFlowPosition['change'], 'number' | 'taskKey' | 'workflowVersionId'>,
  input: Pick<LifecycleAttemptWrite, 'stage' | 'step'>,
): boolean {
  return (
    change.taskKey === null &&
    isPinnedFlow(change) &&
    input.stage === 'provision' &&
    input.step == null
  )
}

export function flowTreeBranchRename(
  change: Pick<LifecycleFlowPosition['change'], 'id' | 'number' | 'taskKey' | 'workflowVersionId'>,
  resource: Pick<LifecycleResourceRecord, 'kind' | 'branch'>,
  rename: NonNullable<LifecycleResourceObservationWrite['renameBranch']>,
): 'rename' | 'already-renamed' | 'conflict' {
  if (
    resource.kind !== 'tree' ||
    change.taskKey === null ||
    !isPinnedFlow(change) ||
    rename.from !== numberedFlowBranch(change.number, change.id) ||
    rename.from === rename.to
  )
    return 'conflict'
  if (resource.branch === rename.from) return 'rename'
  return resource.branch === rename.to ? 'already-renamed' : 'conflict'
}

export const LIFECYCLE_LEASE_MAX_SECONDS = 900

export type LifecycleResourceWriteResult =
  | { kind: 'ok'; resource: LifecycleResourceRecord }
  | { kind: 'not-found' }
  | { kind: 'fenced' }
  | { kind: 'wrong-machine' }
  | { kind: 'conflict' }
  | { kind: 'closed' }
  | { kind: 'parent-missing' }

export type LifecycleClaimWriteResult =
  | { kind: 'ok'; claim: LifecycleClaimRecord }
  | { kind: 'not-found'; changeId: null; machine: null }
  | { kind: 'wrong-machine'; changeId: string; machine: string }

export type LifecycleFlowPin = {
  mode?: string
  workflowVersionId: string
  catalogueVersionId: string
  arguments: Record<string, unknown>
  stepPlan: unknown
}

type LifecycleObligationData = {
  id: string
  stepOrdinal: number
  stepSlug: string
  floor: string
  requirePullRequest: boolean
  expectedExitCode: number
  expectedStatus: string
  floorDeferrable: boolean
  reason: string
  sessionId: string | null
  createdAt: string
  operatorRuling: boolean
}

type LifecycleSatisfaction = {
  satisfiedAt: string
  satisfiedStepOrdinal: number
  satisfiedStepSlug: string
  satisfiedEvidence: unknown[] | null
}

type LifecycleAbandonment = { abandonedAt: string; abandonedReason: string }

export type LifecycleObligation = LifecycleObligationData & {
  stageAttemptId: string
} & {
  [Key in keyof (LifecycleSatisfaction & LifecycleAbandonment)]:
    | (LifecycleSatisfaction & LifecycleAbandonment)[Key]
    | null
}

type LifecycleText = {
  id: string
  stepOrdinal: number
  stepSlug: string
  body: string
  createdAt: string
}

export type LifecycleStepText = {
  id: string
  stageAttemptId: string
  stepOrdinal: number | null
  stepSlug: string | null
  body: string
  createdAt: string | null
  copy: {
    id: string
    stageAttemptId: string
    taskDocumentReference: string
    copiedAt: string
  } | null
}

export type LifecycleFlowMove = Pick<LifecycleFlowFence, 'session' | 'epoch'> & {
  expect?: { attemptId: string; updatedAt: string }
  record?: { attemptId: string; outputs: unknown }
  pin?: LifecycleFlowPin
  round?: { id: string }
  open?: {
    stage: LifecycleStage
    step: string
    idempotencyKey: string
    resetStage?: true
    outputs?: unknown
  }
  close?: { attemptId: string; status: 'done' | 'failed'; outputs: unknown; endedAt: string }
  wait?: { attemptId: string; name: string; payload: unknown }
  resume?: { attemptId: string; outputs: unknown }
  obligations?: {
    add?: (LifecycleObligationData & { target: string })[]
    satisfy?: ({ id: string } & LifecycleSatisfaction)[]
    abandon?: ({ id: string } & LifecycleAbandonment)[]
  }
  texts?: { add?: (LifecycleText & { target: string })[]; remove?: string[] }
  copies?: {
    id: string
    target: string
    workflowTextRecordId: string
    taskDocumentReference: string
    copiedAt: string
  }[]
}

export type LifecycleFlowList = {
  projectId?: string
  session?: string
  taskKeys?: string[]
  keyless?: boolean
  open?: boolean
  updatedSince?: string
  after?: string
  limit?: number
}

export type ListedLifecycleFlow = {
  id: string
  change: LifecycleFlowPosition['change']
  project: string
  workflow: { slug: string; version: number }
  catalogue: { slug: string; version: number }
  attempts: LifecycleAttemptRecord[]
  obligations: LifecycleObligation[]
  treePaths: string[]
}

export type LifecycleFlowPosition = {
  change: LifecycleChangeRecord & {
    workflowVersionId: string | null
    catalogueVersionId: string | null
    arguments: unknown
    stepPlan: unknown
  }
  attempt: LifecycleAttemptRecord | null
}

/** A number identifies its current round, or its last round after it finishes; activeRoundSql is the same rule in SQL. */
export function selectLifecycleRound<T extends Pick<LifecycleChangeRecord, 'outcome' | 'attempt'>>(
  changes: readonly T[],
): T | undefined {
  return changes.reduce<T | undefined>((best, change) => {
    if (!best) return change
    if ((best.outcome === null) !== (change.outcome === null))
      return change.outcome === null ? change : best
    return change.attempt > best.attempt ? change : best
  }, undefined)
}

export const LIFECYCLE_TREE_ARGUMENTS = ['branch', 'worktree'] as const

/** The named branch and worktree belong to a change, not to its successor. */
export function clearLifecycleTreeArguments<T>(
  stored: Readonly<Record<string, T>>,
): Record<string, T> {
  const rest = { ...stored }
  for (const name of LIFECYCLE_TREE_ARGUMENTS) delete rest[name]
  return rest
}
