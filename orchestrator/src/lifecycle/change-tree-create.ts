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
import { nextAttemptNumber } from './lifecycle-next.ts'
import { adoptDecision, type ChangeTreeIdentity, type ObservedWorktree } from './tree-identity.ts'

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
  resolveBase(): Promise<{ base: string; refreshFailure?: string }>
  inspect(path: string): Promise<ObservedWorktree | null>
  withCreateLock(run: () => void): void
  add(input: { identity: ChangeTreeIdentity; base: string; existingBranch: boolean }): void
  observeBranch(branch: string): { tip: string | null; checkedOut: boolean }
  deleteBranch(branch: string, expected: string): void
  relock(identity: ChangeTreeIdentity): void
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

async function addWithRetry(
  identity: ChangeTreeIdentity,
  base: string,
  existingBranch: boolean,
  ports: ChangeTreeCreatePorts,
): Promise<void> {
  const delays = [100, 200, 400, 800, 1_600]
  for (let retry = 0; ; retry += 1) {
    try {
      ports.withCreateLock(() => addSafely(identity, base, existingBranch, ports))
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

async function claimProvision(input: ChangeTreeCreateInput) {
  const { ports, identity, change } = input
  const decision = adoptDecision(identity, await ports.inspect(identity.path))
  const attempts = await ports.readAttempts()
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
        `change tree ${identity.path} kept: ${reason}; resolve the setup evidence with ${PLATFORM_SLUG} change show ${change.taskKey}, or request a guarded release with ${PLATFORM_SLUG} tree remove "${identity.path}"`,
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
  return { decision, setup, attempt, outputs }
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
    (existing) => {
      if (adopted)
        throw new Error(
          `change tree ${identity.path} kept: a release already started; finish it with ${PLATFORM_SLUG} change reconcile ${input.change.id}`,
        )
      return ports.recordObservation({
        id: existing.id,
        ...writeIdentity,
        desired: 'present',
        observed: existing.observed,
      })
    },
  )
}

async function provisionClaimedTree(
  input: ChangeTreeCreateInput,
  { decision, setup, attempt, outputs }: Awaited<ReturnType<typeof claimProvision>>,
  writeIdentity: { session: string; epoch: number; machine: string },
) {
  const { change, identity, ports } = input
  let resource: LifecycleResourceRecord | undefined
  let treeCreated = false
  let addedBase: string | null = null
  let provisionStarted = false
  try {
    resource = await recordPresentIntent(input, writeIdentity, decision.kind === 'adopt')
    const resolved = decision.kind === 'create' ? await ports.resolveBase() : undefined
    if (resolved) {
      treeCreated = true
      await addWithRetry(identity, resolved.base, input.existingBranch, ports)
      addedBase = resolved.base
    } else if (decision.kind === 'adopt' && decision.relock) {
      ports.withCreateLock(() => ports.relock(identity))
    }
    if (setup.kind === 'reuse') ports.attach()
    else {
      if (setup.previous) await ports.undo(resource, setup.previous)
      provisionStarted = true
      await ports.provision(resource, setup.kind)
    }
    const present = await confirmTree(input, writeIdentity, resource)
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
    const message = await compensateSetup(
      input,
      writeIdentity,
      provisionStarted ? resource : undefined,
      addedBase,
      error,
    )
    await ports.writeAttempt({
      stage: 'provision',
      attempt,
      status: 'failed',
      error: message,
      remedy: provisionRemedy(change.taskKey),
    })
    const failure =
      error instanceof Error && error.message === message
        ? error
        : new Error(message, { cause: error })
    Object.assign(failure, { treeCreated })
    throw failure
  }
}

async function confirmTree(
  input: ChangeTreeCreateInput,
  writeIdentity: { session: string; epoch: number; machine: string },
  resource: LifecycleResourceRecord,
) {
  const { identity, ports, change } = input
  const confirmed = adoptDecision(identity, await ports.inspect(identity.path))
  if (confirmed.kind !== 'adopt')
    throw new Error(
      `change tree observation failed: ${confirmed.kind === 'unknown' ? confirmed.reason : 'tree is absent'}; ${provisionRemedy(change.taskKey)}`,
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
  if (!resource || error instanceof RecordApiRequestError) return message
  const { ports, identity } = input
  try {
    await ports.undo(resource, null)
    if (base) {
      ports.withCreateLock(() => ports.removeCreated(identity, base, input.existingBranch))
      await ports.recordObservation({
        ...writeIdentity,
        id: resource.id,
        observed: 'absent',
        desired: 'released',
      })
    }
    return message
  } catch (cleanup) {
    return `${message}; cleanup failed: ${String(cleanup)}`
  }
}
