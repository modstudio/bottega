// concern: record-api-client-lifecycle
/** Typed client for the hosted lifecycle route group. */

import type {
  LifecycleAttemptRecord,
  LifecycleAttemptWrite,
  LifecycleChangeRecord,
  LifecycleClaimRecord,
  LifecycleCloseWrite,
  LifecycleFlowAssign,
  LifecycleFlowFence,
  LifecycleFlowList,
  LifecycleFlowMove,
  LifecycleFlowOpen,
  LifecycleFlowPosition,
  LifecycleObligation,
  LifecycleResourceIntentWrite,
  LifecycleResourceObservationWrite,
  LifecycleResourceRecord,
  LifecycleStageFailureCount,
  LifecycleStepText,
  ListedLifecycleFlow,
} from '../../../shared/lifecycle-contract.ts'
import {
  LIFECYCLE_ATTEMPTS_PAGE_LIMIT,
  LIFECYCLE_CHANGES_PAGE_LIMIT,
  LIFECYCLE_CLAIMS_PAGE_LIMIT,
  LIFECYCLE_OBLIGATIONS_PAGE_LIMIT,
  LIFECYCLE_RESOURCES_PAGE_LIMIT,
  LIFECYCLE_STEP_TEXTS_PAGE_LIMIT,
} from '../../../shared/record-paging-contract.ts'
import type { RecordClientRequest, RecordWriteDestination } from './record-api-client-paths.ts'
import { responseRecord } from './record-api-client-response.ts'
import type {
  LifecycleConversion,
  LifecycleConversionResult,
} from './record-lifecycle-conversion-input.ts'
import { LIFECYCLE_LEASE_HELD } from './record-lifecycle-refusal.ts'
import { TASK_FLOW_STAGE_LIST_WORKFLOW_KEYS_MAX } from './record-task-flow-contract.ts'

type Page<T> = { items: T[]; nextCursor: string | null }

export class LifecycleLeaseHeldError extends Error {
  readonly ownerSession: string
  readonly leaseUntil: string

  constructor(ownerSession: string, leaseUntil: string) {
    super(`lifecycle lease is held by session ${ownerSession} until ${leaseUntil}`)
    this.ownerSession = ownerSession
    this.leaseUntil = leaseUntil
  }
}

export function throwLifecycleLeaseHeld(body: unknown): never {
  const record = responseRecord(body)
  if (
    record.code !== LIFECYCLE_LEASE_HELD ||
    typeof record.ownerSession !== 'string' ||
    typeof record.leaseUntil !== 'string'
  )
    throw new Error('record API returned an invalid lifecycle lease conflict')
  throw new LifecycleLeaseHeldError(record.ownerSession, record.leaseUntil)
}

export type RecordLifecycleClient = {
  convertLifecyclePlan(
    input: LifecycleConversion,
    target: RecordWriteDestination,
  ): Promise<LifecycleConversionResult>
  moveLifecycleFlow(
    id: string,
    input: LifecycleFlowMove,
    target: RecordWriteDestination,
  ): Promise<LifecycleFlowPosition>
  listLifecycleObligations(
    input: { changeId: string; after?: string },
    target: RecordWriteDestination,
  ): Promise<Page<LifecycleObligation>>
  listLifecycleStepTexts(
    input: { changeId: string; after?: string },
    target: RecordWriteDestination,
  ): Promise<Page<LifecycleStepText>>
  openLifecycleFlow(
    input: LifecycleFlowOpen,
    target: RecordWriteDestination,
  ): Promise<LifecycleChangeRecord>
  assignLifecycleFlow(
    input: LifecycleFlowAssign,
    target: RecordWriteDestination,
  ): Promise<LifecycleChangeRecord>
  makeLifecycleFlowCurrent(
    input: LifecycleFlowFence,
    target: RecordWriteDestination,
  ): Promise<LifecycleChangeRecord>
  openLifecycleChange(
    input: { projectId: string; taskKey: string; mode: string },
    destination: RecordWriteDestination,
  ): Promise<LifecycleChangeRecord>
  listLifecycleFlows(
    input: LifecycleFlowList,
    destination: RecordWriteDestination,
  ): Promise<Page<ListedLifecycleFlow>>
  listLifecycleChanges(
    input: {
      projectId: string
      number?: number
      taskKey?: string
      after?: string
      failedAfterLand?: boolean
      open?: boolean
    },
    destination: RecordWriteDestination,
  ): Promise<Page<LifecycleChangeRecord>>
  listLifecycleStageFailures(
    input: { projectId: string; since: string },
    destination: RecordWriteDestination,
  ): Promise<LifecycleStageFailureCount[]>
  closeLifecycleChange(
    id: string,
    input: LifecycleCloseWrite,
    destination: RecordWriteDestination,
  ): Promise<{ kind: 'ok' }>
  getLifecycleChange(
    id: string,
    destination: RecordWriteDestination,
  ): Promise<LifecycleFlowPosition['change']>
  listLifecycleAttempts(
    input: { changeId: string; after?: string },
    destination: RecordWriteDestination,
  ): Promise<Page<LifecycleAttemptRecord>>
  listLifecycleResources(
    input: { changeId: string; after?: string },
    destination: RecordWriteDestination,
  ): Promise<Page<LifecycleResourceRecord>>
  listLifecycleClaims(
    input: { resourceId: string; after?: string },
    destination: RecordWriteDestination,
  ): Promise<Page<LifecycleClaimRecord>>
  takeLifecycleLease(
    id: string,
    input: { session: string; machine: string; ttlSeconds: number },
    destination: RecordWriteDestination,
  ): Promise<{ epoch: number; leaseUntil: string }>
  renewLifecycleLease(
    id: string,
    input: { session: string; epoch: number; ttlSeconds: number },
    destination: RecordWriteDestination,
  ): Promise<{ leaseUntil: string }>
  releaseLifecycleLease(
    id: string,
    input: { session: string; epoch: number },
    destination: RecordWriteDestination,
  ): Promise<{ released: true }>
  writeLifecycleAttempt(
    id: string,
    input: Omit<LifecycleAttemptWrite, 'changeId'>,
    destination: RecordWriteDestination,
  ): Promise<LifecycleAttemptRecord>
  writeLifecycleResourceIntent(
    id: string,
    input: Omit<LifecycleResourceIntentWrite, 'changeId'>,
    destination: RecordWriteDestination,
  ): Promise<LifecycleResourceRecord>
  writeLifecycleResourceObservation(
    id: string,
    input: Omit<LifecycleResourceObservationWrite, 'id'>,
    destination: RecordWriteDestination,
  ): Promise<LifecycleResourceRecord>
  takeLifecycleClaim(
    id: string,
    input: {
      holderKind: LifecycleClaimRecord['holderKind']
      holderId: string
      machine: string
      liveUntil?: string | null
    },
    destination: RecordWriteDestination,
  ): Promise<LifecycleClaimRecord>
  clearLifecycleClaim(
    id: string,
    input: { machine: string },
    destination: RecordWriteDestination,
  ): Promise<LifecycleClaimRecord>
}

const destination = (value: RecordWriteDestination) => ({
  destinationSpaceId: value.destinationSpaceId,
})

const takeLease =
  (request: RecordClientRequest): RecordLifecycleClient['takeLifecycleLease'] =>
  (id, input, target) =>
    request(`/v1/lifecycle/changes/${encodeURIComponent(id)}/lease`, {
      method: 'POST',
      body: JSON.stringify(input),
      acceptedError: { status: 409, schema: throwLifecycleLeaseHeld },
      ...destination(target),
    })

const listChanges =
  (request: RecordClientRequest): RecordLifecycleClient['listLifecycleChanges'] =>
  (input, target) => {
    const query = new URLSearchParams({
      projectId: input.projectId,
      limit: String(LIFECYCLE_CHANGES_PAGE_LIMIT),
    })
    if (input.number !== undefined) query.set('number', String(input.number))
    if (input.taskKey !== undefined) query.set('taskKey', input.taskKey)
    if (input.after !== undefined) query.set('after', input.after)
    if (input.open) query.set('open', 'true')
    if (input.failedAfterLand) query.set('failedAfterLand', 'true')
    return request(`/v1/lifecycle/changes?${query}`, destination(target))
  }

const listFlows =
  (request: RecordClientRequest): RecordLifecycleClient['listLifecycleFlows'] =>
  (input, target) => {
    const { taskKeys, ...filters } = input
    const query = new URLSearchParams({ limit: String(LIFECYCLE_CHANGES_PAGE_LIMIT) })
    for (const [name, value] of Object.entries(filters))
      if (value !== undefined) query.set(name, String(value))
    for (const key of taskKeys ?? []) query.append('taskKeys', key)
    if (taskKeys?.length === 0) return Promise.resolve({ items: [], nextCursor: null })
    return request(`/v1/lifecycle/flows?${query}`, destination(target))
  }

function flowWrites(
  request: RecordClientRequest,
): Pick<
  RecordLifecycleClient,
  'openLifecycleFlow' | 'assignLifecycleFlow' | 'makeLifecycleFlowCurrent'
> {
  return {
    openLifecycleFlow: (input, target) =>
      request('/v1/lifecycle/flows', {
        method: 'POST',
        body: JSON.stringify(input),
        ...destination(target),
      }),
    assignLifecycleFlow: ({ id, ...input }, target) =>
      request(`/v1/lifecycle/flows/${encodeURIComponent(id)}/task`, {
        method: 'POST',
        body: JSON.stringify(input),
        ...destination(target),
      }),
    makeLifecycleFlowCurrent: ({ id, ...input }, target) =>
      request(`/v1/lifecycle/flows/${encodeURIComponent(id)}/current`, {
        method: 'POST',
        body: JSON.stringify(input),
        ...destination(target),
      }),
  }
}

function flowPage<T>(request: RecordClientRequest, path: string, limit: number) {
  return (input: { changeId: string; after?: string }, target: RecordWriteDestination) => {
    const query = new URLSearchParams({ limit: String(limit) })
    if (input.after !== undefined) query.set('after', input.after)
    return request<Page<T>>(
      `/v1/lifecycle/changes/${encodeURIComponent(input.changeId)}/${path}?${query}`,
      destination(target),
    )
  }
}

function flowMoves(
  request: RecordClientRequest,
): Pick<
  RecordLifecycleClient,
  | 'convertLifecyclePlan'
  | 'moveLifecycleFlow'
  | 'listLifecycleObligations'
  | 'listLifecycleStepTexts'
> {
  return {
    convertLifecyclePlan: (input, target) =>
      request('/v1/lifecycle/plans/convert', {
        method: 'POST',
        body: JSON.stringify(input),
        ...destination(target),
      }),
    moveLifecycleFlow: (id, input, target) =>
      request(`/v1/lifecycle/changes/${encodeURIComponent(id)}/moves`, {
        method: 'POST',
        body: JSON.stringify(input),
        ...destination(target),
      }),
    listLifecycleObligations: flowPage(request, 'obligations', LIFECYCLE_OBLIGATIONS_PAGE_LIMIT),
    listLifecycleStepTexts: flowPage(request, 'step-texts', LIFECYCLE_STEP_TEXTS_PAGE_LIMIT),
  }
}

const listStageFailures =
  (request: RecordClientRequest): RecordLifecycleClient['listLifecycleStageFailures'] =>
  (input, target) => {
    const query = new URLSearchParams(input)
    return request(`/v1/lifecycle/stage-failures?${query}`, destination(target))
  }

export function recordLifecycleClient(request: RecordClientRequest): RecordLifecycleClient {
  return {
    ...flowWrites(request),
    ...flowMoves(request),
    openLifecycleChange: (input, target) =>
      request('/v1/lifecycle/changes', {
        method: 'POST',
        body: JSON.stringify(input),
        ...destination(target),
      }),
    listLifecycleChanges: listChanges(request),
    listLifecycleFlows: listFlows(request),
    listLifecycleStageFailures: listStageFailures(request),
    closeLifecycleChange: (id, input, target) =>
      request(`/v1/lifecycle/changes/${encodeURIComponent(id)}/close`, {
        method: 'POST',
        body: JSON.stringify(input),
        ...destination(target),
      }),
    getLifecycleChange: (id, target) =>
      request(`/v1/lifecycle/changes/${encodeURIComponent(id)}`, destination(target)),
    listLifecycleAttempts: (input, target) => {
      const query = new URLSearchParams({ limit: String(LIFECYCLE_ATTEMPTS_PAGE_LIMIT) })
      if (input.after !== undefined) query.set('after', input.after)
      return request(
        `/v1/lifecycle/changes/${encodeURIComponent(input.changeId)}/attempts?${query}`,
        destination(target),
      )
    },
    listLifecycleResources: (input, target) => {
      const query = new URLSearchParams({ limit: String(LIFECYCLE_RESOURCES_PAGE_LIMIT) })
      if (input.after !== undefined) query.set('after', input.after)
      return request(
        `/v1/lifecycle/changes/${encodeURIComponent(input.changeId)}/resources?${query}`,
        destination(target),
      )
    },
    listLifecycleClaims: (input, target) => {
      const query = new URLSearchParams({ limit: String(LIFECYCLE_CLAIMS_PAGE_LIMIT) })
      if (input.after !== undefined) query.set('after', input.after)
      return request(
        `/v1/lifecycle/resources/${encodeURIComponent(input.resourceId)}/claims?${query}`,
        destination(target),
      )
    },
    takeLifecycleLease: takeLease(request),
    renewLifecycleLease: (id, input, target) =>
      request(`/v1/lifecycle/changes/${encodeURIComponent(id)}/lease/renew`, {
        method: 'POST',
        body: JSON.stringify(input),
        ...destination(target),
      }),
    releaseLifecycleLease: (id, input, target) =>
      request(`/v1/lifecycle/changes/${encodeURIComponent(id)}/lease/release`, {
        method: 'POST',
        body: JSON.stringify(input),
        ...destination(target),
      }),
    writeLifecycleAttempt: (id, input, target) =>
      request(`/v1/lifecycle/changes/${encodeURIComponent(id)}/attempts`, {
        method: 'POST',
        body: JSON.stringify(input),
        ...destination(target),
      }),
    writeLifecycleResourceIntent: (id, input, target) =>
      request(`/v1/lifecycle/changes/${encodeURIComponent(id)}/resources`, {
        method: 'POST',
        body: JSON.stringify(input),
        ...destination(target),
      }),
    writeLifecycleResourceObservation: (id, input, target) =>
      request(`/v1/lifecycle/resources/${encodeURIComponent(id)}/observation`, {
        method: 'POST',
        body: JSON.stringify(input),
        ...destination(target),
      }),
    takeLifecycleClaim: (id, input, target) =>
      request(`/v1/lifecycle/resources/${encodeURIComponent(id)}/claims`, {
        method: 'POST',
        body: JSON.stringify({
          holder_kind: input.holderKind,
          holder_id: input.holderId,
          machine: input.machine,
          live_until: input.liveUntil,
        }),
        ...destination(target),
      }),
    clearLifecycleClaim: (id, input, target) =>
      request(`/v1/lifecycle/claims/${encodeURIComponent(id)}/clear`, {
        method: 'POST',
        body: JSON.stringify(input),
        ...destination(target),
      }),
  }
}

export async function listFlowPages(
  read: RecordLifecycleClient['listLifecycleFlows'],
  input: LifecycleFlowList,
  destination: RecordWriteDestination,
): Promise<ListedLifecycleFlow[]> {
  const keys = input.taskKeys
  const cap = TASK_FLOW_STAGE_LIST_WORKFLOW_KEYS_MAX
  if (keys && keys.length > cap) {
    const unique = [...new Set(keys)]
    const chunks = await Promise.all(
      Array.from({ length: Math.ceil(unique.length / cap) }, (_, index) =>
        listFlowPages(
          read,
          { ...input, taskKeys: unique.slice(index * cap, (index + 1) * cap) },
          destination,
        ),
      ),
    )
    return chunks.flat().sort((left, right) => left.id.localeCompare(right.id))
  }
  const items: ListedLifecycleFlow[] = []
  let after: string | undefined
  do {
    const page = await read({ ...input, after }, destination)
    items.push(...page.items)
    after = page.nextCursor ?? undefined
  } while (after !== undefined)
  return items
}
