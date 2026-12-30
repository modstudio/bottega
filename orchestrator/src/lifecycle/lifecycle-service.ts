// concern: lifecycle-service
/** The single lifecycle entry point; adapters call the hosted record client through this port. */

import type {
  LifecycleAttemptRecord,
  LifecycleChangeRecord,
  LifecycleResourceRecord,
  RecordedChangeBranches,
} from '../../../shared/lifecycle-contract.ts'
import type { RecordLifecycleClient } from '../record/record-api-client-lifecycle.ts'
import { RecordApiRequestError } from '../record/record-api-client-response.ts'
import {
  latestAttemptByStage,
  latestFailedForwardAttempts,
  nextLifecycleAction,
} from './lifecycle-next.ts'

export type LifecycleShowResult = {
  change: LifecycleChangeRecord
  attempts: ReadonlyMap<LifecycleAttemptRecord['stage'], LifecycleAttemptRecord>
  resources: readonly import('../../../shared/lifecycle-contract.ts').LifecycleResourceRecord[]
} | null

export type LifecycleChangeListRow = Pick<
  LifecycleChangeRecord,
  'id' | 'taskKey' | 'number' | 'kind' | 'currentStage' | 'outcome'
> & {
  failedForwardStages: {
    stage: LifecycleAttemptRecord['stage']
    error: string | null
    remedy: string | null
  }[]
}

async function readAll<T>(
  read: (after?: string) => Promise<{ items: T[]; nextCursor: string | null }>,
): Promise<T[]> {
  const items: T[] = []
  let after: string | undefined
  do {
    const page = await read(after)
    items.push(...page.items)
    after = page.nextCursor ?? undefined
  } while (after)
  return items
}

const claimMethods = (client: RecordLifecycleClient) => ({
  claims: (
    input: Parameters<RecordLifecycleClient['listLifecycleClaims']>[0],
    destination: Parameters<RecordLifecycleClient['listLifecycleClaims']>[1],
  ) => readAll((after) => client.listLifecycleClaims({ ...input, after }, destination)),
  takeClaim: client.takeLifecycleClaim,
  clearClaim: client.clearLifecycleClaim,
})

const lifecycleMethods = (client: RecordLifecycleClient) => ({
  open: client.openLifecycleChange,
  close: client.closeLifecycleChange,
  list: client.listLifecycleChanges,
  listWithForwardFailures: (
    input: Parameters<RecordLifecycleClient['listLifecycleChanges']>[0],
    destination: Parameters<RecordLifecycleClient['listLifecycleChanges']>[1],
  ) => listChangesWithForwardFailures(client, input, destination),
  stageFailures: client.listLifecycleStageFailures,
  get: client.getLifecycleChange,
  takeLease: client.takeLifecycleLease,
  renewLease: client.renewLifecycleLease,
  releaseLease: client.releaseLifecycleLease,
  writeAttempt: client.writeLifecycleAttempt,
  writeResourceIntent: client.writeLifecycleResourceIntent,
  writeResourceObservation: client.writeLifecycleResourceObservation,
})

async function recordedTreeBranches(
  client: RecordLifecycleClient,
  changes: readonly LifecycleChangeRecord[],
  destination: Parameters<RecordLifecycleClient['listLifecycleResources']>[1],
): Promise<RecordedChangeBranches> {
  const openChanges = changes.filter((candidate) => candidate.outcome === null)
  const resources = await Promise.all(
    openChanges.map((candidate) =>
      readAll((after) =>
        client.listLifecycleResources({ changeId: candidate.id, after }, destination),
      ),
    ),
  )
  return new Map(
    openChanges.map((candidate, index) => [
      candidate.id,
      resources[index]!.find((resource: LifecycleResourceRecord) => resource.kind === 'tree')
        ?.branch ?? null,
    ]),
  )
}

export function selectLatestOpenChange(
  changes: readonly LifecycleChangeRecord[],
): LifecycleChangeRecord | null {
  return (
    changes
      .filter((change) => change.outcome === null)
      .sort((left, right) => right.attempt - left.attempt)[0] ?? null
  )
}

async function openChangeForTask(
  client: RecordLifecycleClient,
  input: { projectId: string; taskKey: string },
  destination: Parameters<RecordLifecycleClient['listLifecycleChanges']>[1],
): Promise<LifecycleChangeRecord | null> {
  const changes = await readAll((after) =>
    client.listLifecycleChanges({ ...input, after }, destination),
  )
  return selectLatestOpenChange(changes)
}

async function listChangesWithForwardFailures(
  client: RecordLifecycleClient,
  input: Parameters<RecordLifecycleClient['listLifecycleChanges']>[0],
  destination: Parameters<RecordLifecycleClient['listLifecycleChanges']>[1],
): Promise<{ items: LifecycleChangeListRow[]; nextCursor: string | null }> {
  const page = await client.listLifecycleChanges(input, destination)
  const items = await Promise.all(
    page.items.map(async (change) => {
      const attempts = await readAll((after) =>
        client.listLifecycleAttempts({ changeId: change.id, after }, destination),
      )
      return {
        id: change.id,
        taskKey: change.taskKey,
        number: change.number,
        kind: change.kind,
        currentStage: change.currentStage,
        outcome: change.outcome,
        failedForwardStages: latestFailedForwardAttempts(attempts).map((attempt) => ({
          stage: attempt.stage,
          error: attempt.error,
          remedy: attempt.remedy,
        })),
      }
    }),
  )
  return { items, nextCursor: page.nextCursor }
}

type OpenChangeInput = {
  projectId: string
  taskKey: string
  mode: string
  session: string
  machine: string
  ttlSeconds: number
  renewOwnedLease?: boolean
}

type ChangeDestination = Parameters<RecordLifecycleClient['listLifecycleChanges']>[1]

function taskChanges(
  client: RecordLifecycleClient,
  input: OpenChangeInput,
  destination: ChangeDestination,
) {
  return readAll((after) =>
    client.listLifecycleChanges(
      { projectId: input.projectId, taskKey: input.taskKey, after },
      destination,
    ),
  )
}

function nextChangeNumber(changes: readonly LifecycleChangeRecord[]) {
  return changes.reduce((latest, change) => Math.max(latest, change.attempt), 0) + 1
}

async function openUnboundChange(
  client: RecordLifecycleClient,
  input: OpenChangeInput,
  destination: ChangeDestination,
  observed: readonly LifecycleChangeRecord[],
): Promise<LifecycleChangeRecord> {
  let expected = nextChangeNumber(observed)
  for (let retry = 0; ; retry += 1) {
    try {
      return await client.openLifecycleChange(
        { projectId: input.projectId, taskKey: input.taskKey, mode: input.mode },
        destination,
      )
    } catch (error) {
      if (
        !input.renewOwnedLease ||
        retry >= 4 ||
        !(error instanceof RecordApiRequestError) ||
        error.status !== 500
      )
        throw error
      // The route masks insert conflicts as 500. Retry only after finding the new row.
      const current = await taskChanges(client, input, destination)
      if (!current.some((change) => change.attempt === expected)) throw error
      expected = nextChangeNumber(current)
    }
  }
}

async function renewOwnedLease(
  client: RecordLifecycleClient,
  input: OpenChangeInput,
  change: LifecycleChangeRecord,
  destination: ChangeDestination,
) {
  const renew = async (epoch: number) => ({
    epoch,
    ...(await client.renewLifecycleLease(
      change.id,
      { session: input.session, epoch, ttlSeconds: input.ttlSeconds },
      destination,
    )),
  })
  try {
    return await renew(change.epoch)
  } catch (error) {
    if (!(error instanceof RecordApiRequestError) || error.status !== 409) throw error
    const current = await client.getLifecycleChange(change.id, destination)
    if (current?.ownerSession !== input.session || current.ownerMachine !== input.machine)
      throw error
    return renew(current.epoch)
  }
}

async function openOrReuseChange(
  client: RecordLifecycleClient,
  input: OpenChangeInput,
  destination: ChangeDestination,
  reuse: (
    changes: readonly LifecycleChangeRecord[],
    recordedBranches: RecordedChangeBranches,
  ) => LifecycleChangeRecord | null | Promise<LifecycleChangeRecord | null>,
): Promise<LifecycleChangeRecord> {
  const changes = await taskChanges(client, input, destination)
  const recordedBranches = await recordedTreeBranches(client, changes, destination)
  const change =
    (await reuse(changes, recordedBranches)) ??
    (await openUnboundChange(client, input, destination, changes))
  const liveOwned =
    input.renewOwnedLease &&
    change.ownerSession === input.session &&
    change.ownerMachine === input.machine &&
    change.leaseUntil &&
    Date.parse(change.leaseUntil) >= Date.now()
  const lease = liveOwned
    ? await renewOwnedLease(client, input, change, destination)
    : await client.takeLifecycleLease(
        change.id,
        {
          session: input.session,
          machine: input.machine,
          ttlSeconds: input.ttlSeconds,
        },
        destination,
      )
  return {
    ...change,
    ownerSession: input.session,
    ownerMachine: input.machine,
    epoch: lease.epoch,
    leaseUntil: lease.leaseUntil,
  }
}

async function showRecordedChange(
  client: RecordLifecycleClient,
  change: LifecycleChangeRecord,
  destination: Parameters<RecordLifecycleClient['listLifecycleChanges']>[1],
): Promise<NonNullable<LifecycleShowResult>> {
  const attempts = await readAll((after) =>
    client.listLifecycleAttempts({ changeId: change.id, after }, destination),
  )
  const resources = await readAll((after) =>
    client.listLifecycleResources({ changeId: change.id, after }, destination),
  )
  return { change, attempts: latestAttemptByStage(attempts), resources }
}

export function lifecycleService(client: RecordLifecycleClient) {
  return {
    ...lifecycleMethods(client),
    attempts: (
      input: Parameters<RecordLifecycleClient['listLifecycleAttempts']>[0],
      destination: Parameters<RecordLifecycleClient['listLifecycleAttempts']>[1],
    ) => readAll((after) => client.listLifecycleAttempts({ ...input, after }, destination)),
    resources: (
      input: Parameters<RecordLifecycleClient['listLifecycleResources']>[0],
      destination: Parameters<RecordLifecycleClient['listLifecycleResources']>[1],
    ) => readAll((after) => client.listLifecycleResources({ ...input, after }, destination)),
    ...claimMethods(client),
    next: nextLifecycleAction,
    openForTask: (
      input: { projectId: string; taskKey: string },
      destination: Parameters<RecordLifecycleClient['listLifecycleChanges']>[1],
    ) => openChangeForTask(client, input, destination),
    openOrReuse: openOrReuseChange.bind(null, client),
    showRecordedChange: showRecordedChange.bind(null, client),
    async show(
      input: { projectId: string; taskKey: string; attempt: number | null },
      destination: Parameters<RecordLifecycleClient['listLifecycleChanges']>[1],
    ): Promise<LifecycleShowResult> {
      const changes = await readAll((after) =>
        client.listLifecycleChanges(
          { projectId: input.projectId, taskKey: input.taskKey, after },
          destination,
        ),
      )
      const change = input.attempt
        ? changes.find((item) => item.attempt === input.attempt)
        : changes.reduce<LifecycleChangeRecord | undefined>(
            (latest, item) => (!latest || item.attempt > latest.attempt ? item : latest),
            undefined,
          )
      if (!change) return null
      return showRecordedChange(client, change, destination)
    },
  }
}

export type LifecycleService = ReturnType<typeof lifecycleService>
