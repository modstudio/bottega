// concern: record-api-client-lifecycle
/** Typed client for the hosted lifecycle route group. */

import {
  LIFECYCLE_ATTEMPTS_PAGE_LIMIT,
  LIFECYCLE_CHANGES_PAGE_LIMIT,
} from '../../../shared/record-paging-contract.ts'
import type { RecordClientRequest, RecordWriteDestination } from './record-api-client-paths.ts'
import type {
  LifecycleAttemptRecord,
  LifecycleAttemptWrite,
  LifecycleChangeRecord,
} from './record-lifecycle.ts'

type Page<T> = { items: T[]; nextCursor: string | null }

export type RecordLifecycleClient = {
  openLifecycleChange(
    input: { projectId: string; taskKey: string; mode: string },
    destination: RecordWriteDestination,
  ): Promise<LifecycleChangeRecord>
  listLifecycleChanges(
    input: { projectId: string; taskKey?: string; after?: string },
    destination: RecordWriteDestination,
  ): Promise<Page<LifecycleChangeRecord>>
  getLifecycleChange(
    id: string,
    destination: RecordWriteDestination,
  ): Promise<LifecycleChangeRecord>
  listLifecycleAttempts(
    input: { changeId: string; after?: string },
    destination: RecordWriteDestination,
  ): Promise<Page<LifecycleAttemptRecord>>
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
}

const destination = (value: RecordWriteDestination) => ({
  destinationSpaceId: value.destinationSpaceId,
})

export function recordLifecycleClient(request: RecordClientRequest): RecordLifecycleClient {
  return {
    openLifecycleChange: (input, target) =>
      request('/v1/lifecycle/changes', {
        method: 'POST',
        body: JSON.stringify(input),
        ...destination(target),
      }),
    listLifecycleChanges: (input, target) => {
      const query = new URLSearchParams({
        projectId: input.projectId,
        limit: String(LIFECYCLE_CHANGES_PAGE_LIMIT),
      })
      if (input.taskKey) query.set('taskKey', input.taskKey)
      if (input.after) query.set('after', input.after)
      return request(`/v1/lifecycle/changes?${query}`, destination(target))
    },
    getLifecycleChange: (id, target) =>
      request(`/v1/lifecycle/changes/${encodeURIComponent(id)}`, destination(target)),
    listLifecycleAttempts: (input, target) => {
      const query = new URLSearchParams({ limit: String(LIFECYCLE_ATTEMPTS_PAGE_LIMIT) })
      if (input.after) query.set('after', input.after)
      return request(
        `/v1/lifecycle/changes/${encodeURIComponent(input.changeId)}/attempts?${query}`,
        destination(target),
      )
    },
    takeLifecycleLease: (id, input, target) =>
      request(`/v1/lifecycle/changes/${encodeURIComponent(id)}/lease`, {
        method: 'POST',
        body: JSON.stringify(input),
        ...destination(target),
      }),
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
  }
}
