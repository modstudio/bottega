// concern: lifecycle change tree creation
/** Orders record intent, narrow-lock git creation, provisioning, and observation. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type {
  LifecycleAttemptRecord,
  LifecycleAttemptWrite,
  LifecycleChangeRecord,
  LifecycleResourceIntentWrite,
  LifecycleResourceObservationWrite,
  LifecycleResourceRecord,
} from '../../../shared/lifecycle-contract.ts'
import { RecordApiRequestError } from '../record/record-api-client-response.ts'
import { writePresentResourceIntent } from './change-tree-resource-intent.ts'
import { ProvisionClaimTaken } from './change-tree-write-fence.ts'
import { nextAttemptNumber } from './lifecycle-next.ts'
import {
  guardedRemovalRemedy,
  guardedTreeReleaseCommand,
  holderReason,
  holderRemedy,
  type RunTreeHolderFact,
} from './run-tree-holder.ts'
import {
  adoptDecision,
  type ChangeTreeIdentity,
  type ObservedWorktree,
  ownsChangeTreeLock,
} from './tree-identity.ts'

type WriteAttempt = Omit<LifecycleAttemptWrite, 'changeId' | 'session' | 'epoch'>

const provisionRemedy = (taskKey: string) =>
  `clear the cause named above, then rerun the command that failed; ` +
  `${PLATFORM_SLUG} change show ${taskKey} shows the change and its tree`

export type ChangeTreeCreatePorts = {
  startProvisioningMeasurement(): (outcome: 'ok' | 'failed') => void
  readAttempts(): Promise<readonly LifecycleAttemptRecord[]>
  writeAttempt(input: WriteAttempt): Promise<void>
  recordIntent(
    input: Omit<LifecycleResourceIntentWrite, 'changeId'>,
  ): Promise<LifecycleResourceRecord>
  recordObservation(
    input: Omit<LifecycleResourceObservationWrite, 'id'> & { id: string },
  ): Promise<LifecycleResourceRecord>
  pathExists(path: string): boolean
  archiveLeftover(path: string): void
  clearMissingRegistration(identity: ChangeTreeIdentity): void
  readChildren(treeId: string): Promise<readonly LifecycleResourceRecord[]>
  releaseHolders(path: string): Promise<readonly RunTreeHolderFact[]>
  acceptsTreeRemove(path: string): boolean
  terminalOwner(path: string): { recordId: string; job: string } | null
  resolveBase(): Promise<{ base: string; refreshFailure?: string }>
  inspect(path: string): Promise<ObservedWorktree | null>
  withCreateLock(run: () => void): void
  add(input: { identity: ChangeTreeIdentity; base: string; existingBranch: boolean }): void
  observeBranch(branch: string): { tip: string | null; checkedOut: boolean }
  deleteBranch(branch: string, expected: string): void
  relock(identity: ChangeTreeIdentity): void
  reattach(identity: ChangeTreeIdentity): void
  attach(): void
  attemptAlive(runId: string): boolean
  undo(
    resource: LifecycleResourceRecord,
    previousSetup: LifecycleAttemptRecord | null,
  ): Promise<void>
  removeCreated(identity: ChangeTreeIdentity, base: string, existingBranch: boolean): void
  provision(resource: LifecycleResourceRecord, setup: 'setup'): Promise<void>
  sleep(ms: number): Promise<void>
}

export const isGitLockFailure = (error: unknown) =>
  /could not lock config file [^\n]+: File exists|\.lock(?:['":]|\s|$)/.test(String(error))

class UnsettledAdd extends Error {}

function prepareAdd(input: ChangeTreeCreateInput, staleRegistration: boolean): void {
  const { identity, ports } = input
  try {
    if (staleRegistration) ports.clearMissingRegistration(identity)
    else if (ports.pathExists(identity.path)) ports.archiveLeftover(identity.path)
  } catch (error) {
    throw new UnsettledAdd(error instanceof Error ? error.message : String(error), {
      cause: error,
    })
  }
}

async function addWithRetry(
  input: ChangeTreeCreateInput,
  base: string,
  staleRegistration: boolean,
): Promise<void> {
  const { identity, existingBranch, ports } = input
  const delays = [100, 200, 400, 800, 1_600]
  for (let retry = 0; ; retry += 1) {
    try {
      ports.withCreateLock(() => {
        if (retry === 0) prepareAdd(input, staleRegistration)
        addSafely(identity, base, existingBranch, ports)
      })
      return
    } catch (error) {
      if (error instanceof UnsettledAdd || !isGitLockFailure(error) || retry >= delays.length)
        throw error
      await ports.sleep(delays[retry]!)
    }
  }
}

function addSafely(
  identity: ChangeTreeIdentity,
  base: string,
  existingBranch: boolean,
  ports: ChangeTreeCreatePorts,
): void {
  const branch = identity.branch
  const absent = !existingBranch && ports.observeBranch(branch).tip === null
  try {
    ports.add({ identity, base, existingBranch })
  } catch (error) {
    if (!absent) throw error
    const { tip, checkedOut } = ports.observeBranch(branch)
    if (tip === null) throw error
    if (tip !== base || checkedOut)
      throw new UnsettledAdd(`git add failed: ${String(error)}; kept branch ${branch} at ${tip}`, {
        cause: error,
      })
    ports.deleteBranch(branch, base)
    throw error
  }
}

type SetupDecision =
  | { kind: 'setup'; previous: LifecycleAttemptRecord | null }
  | { kind: 'reuse' }
  | { kind: 'hold'; reason: string }

function attemptMode(attempt: LifecycleAttemptRecord): unknown {
  return (attempt.outputs as { treeMode?: unknown } | null)?.treeMode
}

function setupDecision(
  adopted: boolean,
  attempts: readonly LifecycleAttemptRecord[],
  liveRunIds: ReadonlySet<string>,
): SetupDecision {
  const setups = attempts
    .filter((row) => row.stage === 'provision' && attemptMode(row) !== 'reuse')
    .sort((left, right) => right.attempt - left.attempt)
  const active = attempts.find(
    (row) =>
      row.stage === 'provision' &&
      row.status === 'running' &&
      row.idempotencyKey &&
      liveRunIds.has(row.idempotencyKey),
  )
  if (active)
    return {
      kind: 'hold',
      reason: `provision attempt ${active.attempt} is running for ${active.idempotencyKey}`,
    }
  if (!adopted) return { kind: 'setup', previous: null }
  const latest = setups[0]
  if (!latest) return { kind: 'hold', reason: 'no setup attempt is recorded' }
  if (latest.status === 'done') return { kind: 'reuse' }
  if (latest.status === 'running' && !latest.idempotencyKey)
    return { kind: 'hold', reason: 'the running attempt has no recorded run identity' }
  if (attemptMode(latest) !== 'setup' && setups.some((row) => row.status === 'done'))
    return { kind: 'hold', reason: 'an unmarked attempt followed a completed setup' }
  return { kind: 'setup', previous: latest }
}

type ChangeTreeCreateInput = {
  change: LifecycleChangeRecord
  identity: ChangeTreeIdentity
  session: string
  machine: string
  existingBranch: boolean
  runId?: string
  claim?(tree: LifecycleResourceRecord): Promise<void>
  ports: ChangeTreeCreatePorts
}

export async function createChangeTree(input: ChangeTreeCreateInput) {
  const finish = input.ports.startProvisioningMeasurement()
  let tree: Awaited<ReturnType<typeof createAndProvisionTree>> | undefined
  try {
    tree = await createAndProvisionTree(input)
    return tree
  } finally {
    // A reused tree records nothing: the report takes a median over every row, and reuse is not provisioning.
    if (!tree || tree.treeCreated) {
      try {
        finish(tree ? 'ok' : 'failed')
      } catch (error) {
        console.error('Could not record change-tree provisioning measurement', error)
      }
    }
  }
}

export function otherRunSetupUnfinished(
  attempts: readonly LifecycleAttemptRecord[],
  runId: string | undefined,
): boolean {
  return attempts.some(
    (row) =>
      row.stage === 'provision' &&
      row.status === 'running' &&
      (row.idempotencyKey === null || row.idempotencyKey !== runId),
  )
}

export async function ambiguousSetupRemedy(
  ports: Pick<ChangeTreeCreatePorts, 'releaseHolders' | 'terminalOwner' | 'acceptsTreeRemove'>,
  path: string,
): Promise<string> {
  const holders = await ports.releaseHolders(path)
  const live = holders.find((holder) => holder.kind === 'live-run' || holder.kind === 'unreadable')
  if (live) return `${holderReason(live)}; ${holderRemedy(live)}`
  const command = guardedTreeReleaseCommand(
    path,
    ports.terminalOwner(path),
    ports.acceptsTreeRemove(path),
  )
  if (command) return `run ${command}, then rerun`
  const holder = holders[0] ?? { kind: 'unreadable', what: `a terminal owner for ${path}` }
  return `${holderReason(holder)}; ${holderRemedy(holder)}`
}

async function claimProvision(input: ChangeTreeCreateInput) {
  const { ports, identity, change } = input
  const attempts = await ports.readAttempts()
  const observed = await ports.inspect(identity.path)
  const registeredFolder = observed !== null && ports.pathExists(identity.path)
  if (
    identity.taskKey !== null &&
    !input.existingBranch &&
    (registeredFolder || otherRunSetupUnfinished(attempts, input.runId))
  )
    throw new ProvisionClaimTaken(`change tree ${identity.path} is already claimed`)
  const staleRegistration =
    observed !== null && !registeredFolder && ownsChangeTreeLock(identity, observed)
  const branch = observed?.branch === null ? ports.observeBranch(identity.branch) : undefined
  const decision = adoptDecision(identity, staleRegistration ? null : observed, branch)
  const attempt = nextAttemptNumber(attempts, 'provision')
  const liveRunIds = new Set(
    attempts.flatMap((row) =>
      row.status === 'running' && row.idempotencyKey && ports.attemptAlive(row.idempotencyKey)
        ? [row.idempotencyKey]
        : [],
    ),
  )
  const setup = setupDecision(decision.kind === 'adopt', attempts, liveRunIds)
  if (decision.kind === 'unknown' || setup.kind === 'hold') {
    const reason =
      decision.kind === 'unknown' ? decision.reason : setup.kind === 'hold' ? setup.reason : ''
    throw Object.assign(
      new Error(
        `change tree ${identity.path} kept: ${reason}; ${await ambiguousSetupRemedy(ports, identity.path)}; ${PLATFORM_SLUG} change show ${change.taskKey ?? change.id} shows the change`,
      ),
      { treeCreated: false },
    )
  }
  const outputs = { treeMode: setup.kind }
  await ports.writeAttempt({
    stage: 'provision',
    attempt,
    status: 'running',
    idempotencyKey: input.runId,
    outputs,
  })
  return { decision, setup, attempt, outputs, staleRegistration }
}

async function createAndProvisionTree(
  input: ChangeTreeCreateInput,
): Promise<LifecycleResourceRecord & { treeCreated: boolean }> {
  const { change, session, machine } = input
  const writeIdentity = { session, epoch: change.epoch, machine }
  const claim = await claimProvision(input)
  return provisionClaimedTree(input, claim, writeIdentity)
}

async function recordPresentIntent(
  input: ChangeTreeCreateInput,
  writeIdentity: {
    session: string
    epoch: number
    machine: string
  },
  adopted: boolean,
  setup: 'setup' | 'reuse',
) {
  const { ports, identity } = input
  return writePresentResourceIntent(
    () =>
      ports.recordIntent({
        ...writeIdentity,
        kind: 'tree',
        path: identity.path,
        branch: identity.branch,
        desired: 'present',
        observed: 'unknown',
      }),
    async (existing) => {
      if (
        adopted &&
        !(
          existing.observed === 'present' &&
          setup === 'reuse' &&
          allChildrenPresent(await ports.readChildren(existing.id))
        )
      ) {
        const holders = await ports.releaseHolders(identity.path)
        throw new Error(releaseRefusal(input, holders, ports.acceptsTreeRemove(identity.path)))
      }
      return ports.recordObservation({
        id: existing.id,
        ...writeIdentity,
        desired: 'present',
        observed: existing.observed,
      })
    },
  )
}

function allChildrenPresent(children: readonly LifecycleResourceRecord[]): boolean {
  return children.every((child) => child.observed === 'present')
}

function releaseRefusal(
  { identity, change }: ChangeTreeCreateInput,
  holders: readonly RunTreeHolderFact[],
  acceptsTreeRemove: boolean,
): string {
  const reasons = holders.map((fact) => `${holderReason(fact)}; ${holderRemedy(fact)}`)
  const actions = [...reasons, `finish it with ${PLATFORM_SLUG} change reconcile ${change.id}`]
  const cursorOnly =
    holders.length > 0 && holders.every((fact) => fact.kind === 'cursor-names-tree')
  return `change tree ${identity.path} kept: a release already started; ${actions.join('; ')}${guardedRemovalRemedy(cursorOnly && acceptsTreeRemove, identity.path)}`
}

async function provisionClaimedTree(
  input: ChangeTreeCreateInput,
  {
    decision,
    setup,
    attempt,
    outputs,
    staleRegistration,
  }: Awaited<ReturnType<typeof claimProvision>>,
  writeIdentity: { session: string; epoch: number; machine: string },
) {
  const { identity, ports } = input
  let resource: LifecycleResourceRecord | undefined
  let treeCreated = false
  let addedBase: string | null = null
  let provisionStarted = false
  let earlierUndoRunning = false
  try {
    resource = await recordPresentIntent(
      input,
      writeIdentity,
      decision.kind === 'adopt',
      setup.kind,
    )
    const resolved = decision.kind === 'create' ? await ports.resolveBase() : undefined
    if (resolved) {
      treeCreated = true
      await addWithRetry(input, resolved.base, staleRegistration)
      addedBase = resolved.base
    } else if (decision.kind === 'adopt' && (decision.relock || decision.reattach)) {
      ports.withCreateLock(() => {
        if (decision.reattach) ports.reattach(identity)
        if (decision.relock) ports.relock(identity)
      })
    }
    if (setup.kind === 'reuse') ports.attach()
    else {
      if (setup.previous) {
        earlierUndoRunning = true
        await ports.undo(resource, setup.previous)
        earlierUndoRunning = false
      }
      provisionStarted = true
      await ports.provision(resource, setup.kind)
    }
    const present = await confirmTree(input, writeIdentity, resource)
    await input.claim?.(present)
    await ports.writeAttempt({
      stage: 'provision',
      attempt,
      status: 'done',
      outputs: {
        ...outputs,
        ...(resolved?.refreshFailure ? { baseRefreshFailure: resolved.refreshFailure } : {}),
      },
    })
    return { ...present, treeCreated }
  } catch (error) {
    const { message, unfinished } = await compensateSetup(
      input,
      writeIdentity,
      provisionStarted ? resource : undefined,
      addedBase,
      error,
    )
    throw await settleProvisionFailure(input, {
      attempt,
      error,
      message,
      treeCreated,
      preserveTree: unfinished || earlierUndoRunning,
    })
  }
}

async function settleProvisionFailure(
  { identity, ports }: ChangeTreeCreateInput,
  state: {
    attempt: number
    error: unknown
    message: string
    treeCreated: boolean
    preserveTree: boolean
  },
): Promise<Error> {
  const { attempt, error, treeCreated, preserveTree } = state
  let { message } = state
  if (!preserveTree) {
    try {
      await ports.writeAttempt({
        stage: 'provision',
        attempt,
        status: 'failed',
        error: message,
        remedy: provisionRemedy(identity.taskKey ?? identity.changeId),
      })
    } catch (recordError) {
      message += `; could not mark the provision attempt failed: ${String(recordError)}`
    }
  }
  const failure =
    error instanceof Error && error.message === message
      ? error
      : new Error(message, { cause: error })
  return Object.assign(failure, { treeCreated, preserveTree })
}

async function confirmTree(
  input: ChangeTreeCreateInput,
  writeIdentity: { session: string; epoch: number; machine: string },
  resource: LifecycleResourceRecord,
) {
  const { identity, ports } = input
  const confirmed = adoptDecision(identity, await ports.inspect(identity.path))
  if (confirmed.kind !== 'adopt')
    throw new Error(
      `change tree observation failed: ${confirmed.kind === 'unknown' ? confirmed.reason : 'tree is absent'}; ${provisionRemedy(identity.taskKey ?? identity.changeId)}`,
    )
  return ports.recordObservation({
    id: resource.id,
    ...writeIdentity,
    observed: 'present',
  })
}

async function compensateSetup(
  input: ChangeTreeCreateInput,
  writeIdentity: { session: string; epoch: number; machine: string },
  resource: LifecycleResourceRecord | undefined,
  base: string | null,
  error: unknown,
) {
  const message = String((error as Error)?.message ?? error)
  if (error instanceof RecordApiRequestError && error.status === 409)
    return { message, unfinished: true }
  if (!resource) return { message, unfinished: false }
  const { ports, identity } = input
  try {
    await ports.undo(resource, null)
    if (!base) return { message, unfinished: false }
    await ports.recordObservation({
      ...writeIdentity,
      id: resource.id,
      observed: 'unknown',
      desired: 'released',
    })
    ports.withCreateLock(() => ports.removeCreated(identity, base, input.existingBranch))
  } catch (cleanup) {
    return { message: `${message}; cleanup failed: ${String(cleanup)}`, unfinished: true }
  }
  try {
    await ports.recordObservation({
      ...writeIdentity,
      id: resource.id,
      observed: 'absent',
      desired: 'released',
    })
    return { message, unfinished: false }
  } catch (observation) {
    return {
      message: `${message}; ${String((observation as Error)?.message ?? observation)}`,
      unfinished: false,
    }
  }
}
