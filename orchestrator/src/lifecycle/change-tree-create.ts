// concern: lifecycle change tree creation
/** Orders record intent, narrow-lock git creation, provisioning, and observation. */

import { PLATFORM_NAME, PLATFORM_SLUG } from '../../../shared/brand.ts'
import type {
  LifecycleAttemptRecord,
  LifecycleAttemptWrite,
  LifecycleChangeRecord,
  LifecycleResourceIntentWrite,
  LifecycleResourceObservationWrite,
  LifecycleResourceRecord,
} from '../../../shared/lifecycle-contract.ts'
import { writePresentResourceIntent } from './change-tree-resource-intent.ts'
import { latestAttemptByStage } from './lifecycle-next.ts'
import { adoptDecision, type ChangeTreeIdentity, type ObservedWorktree } from './tree-identity.ts'

type WriteAttempt = Omit<LifecycleAttemptWrite, 'changeId' | 'session' | 'epoch'>

const provisionRemedy = (taskKey: string) =>
  `clear the cause named in the error, then rerun the ${PLATFORM_NAME} command; ` +
  `${PLATFORM_SLUG} change show ${taskKey} shows the change`

export type ChangeTreeCreatePorts = {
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
  relock(identity: ChangeTreeIdentity): void
  provision(resource: LifecycleResourceRecord): Promise<void>
  sleep(ms: number): Promise<void>
}

export const isGitLockFailure = (error: unknown) => /\.lock(?:['":]|\s|$)/.test(String(error))

async function addWithRetry(
  identity: ChangeTreeIdentity,
  base: string,
  existingBranch: boolean,
  ports: ChangeTreeCreatePorts,
): Promise<void> {
  const delays = [100, 200, 400, 800, 1_600]
  for (let retry = 0; ; retry += 1) {
    try {
      ports.withCreateLock(() => ports.add({ identity, base, existingBranch }))
      return
    } catch (error) {
      if (!isGitLockFailure(error) || retry >= delays.length) throw error
      await ports.sleep(delays[retry]!)
    }
  }
}

export async function createChangeTree(input: {
  change: LifecycleChangeRecord
  identity: ChangeTreeIdentity
  session: string
  machine: string
  existingBranch: boolean
  ports: ChangeTreeCreatePorts
}): Promise<LifecycleResourceRecord & { treeCreated: boolean }> {
  const { change, identity, session, machine, ports } = input
  const writeIdentity = { session, epoch: change.epoch, machine }
  const prior = latestAttemptByStage(await ports.readAttempts()).get('provision')
  const attempt = (prior?.attempt ?? 0) + 1
  await ports.writeAttempt({ stage: 'provision', attempt, status: 'running' })
  const resource = await writePresentResourceIntent(
    () =>
      ports.recordIntent({
        ...writeIdentity,
        kind: 'tree',
        path: identity.path,
        branch: identity.branch,
        desired: 'present',
        observed: 'unknown',
      }),
    (existing) =>
      ports.recordObservation({
        id: existing.id,
        ...writeIdentity,
        desired: 'present',
        observed: existing.observed,
      }),
  )
  let treeCreated = false
  try {
    const resolved = await ports.resolveBase()
    const observed = await ports.inspect(identity.path)
    const decision = adoptDecision(identity, observed)
    if (decision.kind === 'unknown')
      throw new Error(
        `change tree identity is unknown: ${decision.reason}; ${provisionRemedy(change.taskKey)}`,
      )
    if (decision.kind === 'create') {
      treeCreated = true
      await addWithRetry(identity, resolved.base, input.existingBranch, ports)
    } else if (decision.relock) ports.withCreateLock(() => ports.relock(identity))
    await ports.provision(resource)
    const confirmed = adoptDecision(identity, await ports.inspect(identity.path))
    if (confirmed.kind !== 'adopt')
      throw new Error(
        `change tree observation failed: ${confirmed.kind === 'unknown' ? confirmed.reason : 'tree is absent'}; ${provisionRemedy(change.taskKey)}`,
      )
    const present = await ports.recordObservation({
      id: resource.id,
      ...writeIdentity,
      observed: 'present',
    })
    await ports.writeAttempt({
      stage: 'provision',
      attempt,
      status: 'done',
      outputs: resolved.refreshFailure
        ? { baseRefreshFailure: resolved.refreshFailure }
        : undefined,
    })
    return { ...present, treeCreated }
  } catch (error) {
    const message = String((error as Error)?.message ?? error)
    await ports.writeAttempt({
      stage: 'provision',
      attempt,
      status: 'failed',
      error: message,
      remedy: provisionRemedy(change.taskKey),
    })
    const failure = error instanceof Error ? error : new Error(message)
    Object.assign(failure, { treeCreated })
    throw failure
  }
}
