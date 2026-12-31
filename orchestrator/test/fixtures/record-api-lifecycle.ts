import type {
  LifecycleAttemptRecord,
  LifecycleClaimRecord,
  LifecycleFlowPosition,
  LifecycleResourceRecord,
} from '../../../shared/lifecycle-contract.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { nowIso } from '../../src/database/db.ts'
import type { RecordApiClient } from '../../src/record/record-api-client.ts'
import { createMemoryRecordApiClient } from './record-api.ts'

/** The four pin columns of a change that no workflow has pinned. */
export const unpinnedFlow = {
  workflowVersionId: null,
  catalogueVersionId: null,
  arguments: null,
  stepPlan: null,
}

export function memoryLifecycleRecord() {
  const changes: LifecycleFlowPosition['change'][] = []
  const trees = new Map<string, LifecycleResourceRecord>()
  const children = new Map<string, LifecycleResourceRecord>()
  const attempts: LifecycleAttemptRecord[] = []
  const claims = new Map<string, LifecycleClaimRecord>()
  const stamp = { createdAt: nowIso(), updatedAt: nowIso() }
  let completionError: string | undefined
  const client = {
    ...createMemoryRecordApiClient(),
    whoami: async () => ({
      user: { id: 'user-a' },
      activeSpaceId: 'space-a',
      personalSpaceId: 'space-a',
      memberships: [{ space_id: 'space-a', slug: 'space-a', role: 'owner', permission: 'write' }],
    }),
    listLifecycleChanges: async ({ projectId, taskKey }) => ({
      items: changes.filter(
        (row) => row.projectId === projectId && (!taskKey || row.taskKey === taskKey),
      ),
      nextCursor: null,
    }),
    openLifecycleChange: async ({ projectId, taskKey, mode }) => {
      const change = {
        ...stamp,
        ...unpinnedFlow,
        id: newRecordId(),
        projectId,
        taskKey,
        mode,
        attempt: changes.length + 1,
        number: null,
        kind: null,
        currentAt: null,
        currentStage: null,
        outcome: null,
        ownerSession: null,
        ownerMachine: null,
        leaseUntil: null,
        epoch: 1,
      }
      changes.push(change)
      return change
    },
    getLifecycleChange: async (id) => changes.find((change) => change.id === id)!,
    takeLifecycleLease: async (id, { session, machine }) => {
      const change = changes.find((row) => row.id === id)!
      const leaseUntil = new Date(Date.now() + 60_000).toISOString()
      Object.assign(change, { ownerSession: session, ownerMachine: machine, leaseUntil })
      return { epoch: change.epoch, leaseUntil }
    },
    renewLifecycleLease: async () => ({ leaseUntil: new Date(Date.now() + 60_000).toISOString() }),
    releaseLifecycleLease: async (id, { session, epoch }) => {
      const change = changes.find((row) => row.id === id)
      const released = change?.ownerSession === session && change.epoch === epoch
      if (!released) throw new Error('smoke lifecycle lease is not owned')
      Object.assign(change, { ownerSession: null, ownerMachine: null, leaseUntil: null })
      return { released: true }
    },
    listLifecycleResources: async ({ changeId }) => ({
      items: [...trees.values(), ...children.values()].filter((tree) => tree.changeId === changeId),
      nextCursor: null,
    }),
    listLifecycleAttempts: async ({ changeId }) => ({
      items: attempts.filter((row) => row.changeId === changeId),
      nextCursor: null,
    }),
    writeLifecycleAttempt: async (changeId, input) => {
      if (input.status === 'done' && completionError) {
        const message = completionError
        completionError = undefined
        throw new Error(message)
      }
      const index = attempts.findIndex(
        (row) => row.changeId === changeId && row.attempt === input.attempt,
      )
      const previous = attempts[index]
      const attempt = {
        ...stamp,
        ...input,
        id: previous?.id ?? newRecordId(),
        changeId,
        idempotencyKey: input.idempotencyKey ?? previous?.idempotencyKey ?? null,
        outputs: input.outputs ?? previous?.outputs ?? null,
        error: input.error ?? null,
        remedy: input.remedy ?? null,
        waitName: null,
        startedAt: null,
        endedAt: null,
        waitPayload: null,
      }
      if (previous) attempts[index] = attempt
      else attempts.push(attempt)
      return attempt
    },
    writeLifecycleResourceIntent: async (changeId, input) => {
      const resources = input.kind === 'tree' ? trees : children
      const key = input.kind === 'tree' ? changeId : `${changeId}:${input.kind}:${input.name}`
      const tree = resources.get(key) ?? {
        ...stamp,
        ...input,
        id: newRecordId(),
        changeId,
        observedAt: null,
        path: input.path ?? null,
        branch: input.branch ?? null,
        parentId: input.parentId ?? null,
        name: input.name ?? null,
        undo: input.undo ?? null,
      }
      resources.set(key, tree)
      return tree
    },
    writeLifecycleResourceObservation: async (id, { observed, desired, undo }) => {
      const tree = [...trees.values(), ...children.values()].find((row) => row.id === id)!
      Object.assign(tree, { observed, desired: desired ?? tree.desired, undo: undo ?? tree.undo })
      return tree
    },
    listLifecycleClaims: async ({ resourceId }) => ({
      items: [...claims.values()].filter(
        (claim) => claim.resourceId === resourceId && !claim.clearedAt,
      ),
      nextCursor: null,
    }),
    takeLifecycleClaim: async (resourceId, input) => {
      const claim = {
        ...input,
        resourceId,
        id: newRecordId(),
        createdAt: nowIso(),
        liveUntil: input.liveUntil ?? null,
        clearedAt: null,
      }
      claims.set(claim.id, claim)
      return claim
    },
    clearLifecycleClaim: async (id) => {
      const claim = claims.get(id)!
      claim.clearedAt = nowIso()
      return claim
    },
  } satisfies RecordApiClient
  return {
    client,
    changes,
    trees,
    attempts,
    openClaims: () => [...claims.values()].filter((claim) => !claim.clearedAt),
    failNextCompletion: (message: string) => {
      completionError = message
    },
  }
}
