// concern: shared SQLite and real Postgres flow list coverage
import { expect, test } from 'bun:test'
import type { LifecycleFlowPin } from '../../../shared/lifecycle-contract.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { flowListReads } from '../workflow/flow-list-reads.ts'
import type { RecordLifecycleClient } from './record-api-client-lifecycle.ts'

const session = 'list-flow-owner'
const target = { destinationSpaceId: '' }
const at = '2026-12-25T12:00:00.000Z'

async function open(client: RecordLifecycleClient, projectId: string, owner = session) {
  return client.openLifecycleFlow(
    { projectId, session: owner, machine: 'list-flow-machine' },
    target,
  )
}

async function startPinned(
  client: RecordLifecycleClient,
  projectId: string,
  pin: LifecycleFlowPin,
  taskKey?: string,
  stage: 'explore' | 'plan' | 'land' = 'explore',
  owner = session,
) {
  const flow = await open(client, projectId, owner)
  const fence = { session: owner, epoch: flow.epoch }
  if (taskKey)
    await client.assignLifecycleFlow({ id: flow.id, ...fence, taskKey, kind: 'fix' }, target)
  return client.moveLifecycleFlow(
    flow.id,
    {
      ...fence,
      pin,
      open: { stage, step: 'first-step', idempotencyKey: 'first-step' },
      obligations: {
        add: [
          {
            id: newRecordId(),
            target: 'open',
            stepOrdinal: 0,
            stepSlug: 'first-step',
            floor: 'proof',
            reason: 'required',
            sessionId: session,
            createdAt: at,
            operatorRuling: false,
            requirePullRequest: false,
            expectedExitCode: 0,
            expectedStatus: 'done',
            floorDeferrable: true,
          },
        ],
      },
    },
    target,
  )
}

function shippingBranchContract(
  store: () => RecordLifecycleClient,
  project: () => string,
  seed: () => LifecycleFlowPin,
) {
  test('close-out finds the recorded branch only for a flow in a shipping stage', async () => {
    const owner = 'close-out-flow-owner'
    const client = store()
    const projectId = project()
    const pin = { ...seed(), arguments: { branch: 'saved-branch' } }
    const landed = await startPinned(client, projectId, pin, 'DEV-CLOSE-SHIP', 'land', owner)
    await startPinned(client, projectId, pin, 'DEV-CLOSE-PLAN', 'plan', owner)
    await client.writeLifecycleResourceIntent(
      landed.change.id,
      {
        session: owner,
        machine: 'list-flow-machine',
        epoch: landed.change.epoch,
        kind: 'tree',
        path: '/trees/shipping',
        branch: 'external-branch',
        desired: 'present',
        observed: 'present',
      },
      target,
    )
    const reads: string[] = []
    const empty = async () => []
    const lookup = flowListReads(
      {
        listFlows: async (input) =>
          (await client.listLifecycleFlows({ ...input, projectId }, target)).items,
        listStages: empty,
        listOpenStages: empty,
        openStageWorktrees: empty,
        closeOutShipTaskStage: empty,
        cursorLifecycleForSession: empty,
        keyedStageHistory: empty,
      },
      async (_project, changeId) => {
        reads.push(changeId)
        const { items } = await client.listLifecycleResources({ changeId }, target)
        const tree = items.find(({ kind }) => kind === 'tree')
        return tree ? { branch: tree.branch, worktree: tree.path } : null
      },
    )
    const name = (await client.listLifecycleFlows({ projectId, session: owner }, target)).items[0]!
      .project
    expect(await lookup.closeOutShipTaskStage(owner, name, 'external-branch')).toMatchObject([
      { id: landed.change.number },
    ])
    expect(await lookup.closeOutShipTaskStage(owner, name, 'saved-branch')).toEqual([])
    expect(reads).toEqual([landed.change.id, landed.change.id])
  })
}

export function lifecycleFlowListContract(
  store: () => RecordLifecycleClient,
  project: () => string,
  seed: () => LifecycleFlowPin,
) {
  shippingBranchContract(store, project, seed)
  shipReadFailureContract(store, project, seed)
  test('lists pinned flows with steps and obligations, and pages the server-filtered rows', async () => {
    const client = store()
    const projectId = project()
    const pin = { ...seed(), arguments: { branch: 'list-proof' } }
    await open(client, projectId)
    const incomplete = await open(client, projectId)
    await client.moveLifecycleFlow(incomplete.id, { session, epoch: incomplete.epoch, pin }, target)
    const key = 'DEV-LIST-FLOW'
    const [keyless, keyed] = [
      await startPinned(client, projectId, pin),
      await startPinned(client, projectId, pin, key),
    ]
    const ids = [keyless.change.id, keyed.change.id].sort()
    const trees = [
      { change: keyless.change, desired: 'present', observed: 'present' },
      { change: keyed.change, desired: 'released', observed: 'absent' },
    ] as const
    for (const { change, desired, observed } of trees)
      await client.writeLifecycleResourceIntent(
        change.id,
        {
          session,
          machine: 'list-flow-machine',
          epoch: change.epoch,
          kind: 'tree',
          path: `/trees/${change.id}`,
          desired,
          observed,
        },
        target,
      )
    const read = (filters: Parameters<RecordLifecycleClient['listLifecycleFlows']>[0]) =>
      client.listLifecycleFlows({ session, ...filters }, target)
    const first = await read({ projectId, open: true, limit: 1 })
    expect(first.items.map(({ id }) => id)).toEqual(ids.slice(0, 1))
    expect(first.nextCursor).toBe(ids[0]!)
    const second = await read({ projectId, open: true, limit: 1, after: first.nextCursor! })
    expect(second.items.map(({ id }) => id)).toEqual(ids.slice(1))
    expect(second.nextCursor).toBeNull()
    expect(first.items[0]).toMatchObject({
      change: pin,
      workflow: { slug: expect.any(String), version: 1 },
      catalogue: { slug: expect.any(String), version: 1 },
      attempts: [{ step: 'first-step', status: 'running' }],
      obligations: [{ stepSlug: 'first-step', floor: 'proof' }],
    })
    expect(first.items[0]!.obligations).toEqual(
      (await client.listLifecycleObligations({ changeId: ids[0]! }, target)).items,
    )
    expect(
      Object.fromEntries((await read({ open: true })).items.map((row) => [row.id, row.treePaths])),
    ).toEqual({ [keyless.change.id]: [`/trees/${keyless.change.id}`], [keyed.change.id]: [] })
    expect((await read({ keyless: true })).items.map(({ id }) => id)).toEqual([keyless.change.id])
    expect((await read({ taskKeys: ['DEV-OTHER', key] })).items.map(({ id }) => id)).toEqual([
      keyed.change.id,
    ])
    expect((await read({ taskKeys: [] })).items).toEqual([])
    expect((await read({ projectId: newRecordId() })).items).toEqual([])
    expect((await read({ session: 'another-session' })).items).toEqual([])
    expect((await read({ updatedSince: '2099-01-01T00:00:00.000Z' })).items).toEqual([])
    expect((await read({ updatedSince: at })).items.map(({ id }) => id)).toEqual(ids)
    await Bun.sleep(5)
    const waiting = await client.moveLifecycleFlow(
      keyed.change.id,
      {
        session,
        epoch: keyed.change.epoch,
        wait: { attemptId: keyed.attempt!.id, name: 'ruling', payload: { question: 'q' } },
      },
      target,
    )
    expect(waiting.attempt!.updatedAt > waiting.change.updatedAt).toBeTrue()
    expect(
      (await read({ updatedSince: waiting.attempt!.updatedAt })).items.map(({ id }) => id),
    ).toEqual([keyed.change.id])
    await client.moveLifecycleFlow(
      keyless.change.id,
      {
        session,
        epoch: keyless.change.epoch,
        close: { attemptId: keyless.attempt!.id, status: 'done', outputs: [], endedAt: at },
      },
      target,
    )
    expect((await read({ open: true })).items.map(({ id }) => id)).toEqual([keyed.change.id])
    expect((await read({})).items.map(({ id }) => id)).toEqual(ids)
  })
}

function shipReadFailureContract(
  store: () => RecordLifecycleClient,
  project: () => string,
  seed: () => LifecycleFlowPin,
) {
  test('close-out finds a matching shipping flow despite another tree read failure', async () => {
    const client = store()
    const projectId = project()
    const owner = 'close-out-tree-read-owner'
    const pin = seed()
    const failed = await startPinned(client, projectId, pin, 'DEV-TREE-UNREADABLE', 'land', owner)
    const match = await startPinned(client, projectId, pin, 'DEV-TREE-READABLE', 'land', owner)
    const empty = async () => []
    const lookup = flowListReads(
      {
        listFlows: async (input) =>
          (await client.listLifecycleFlows({ ...input, projectId }, target)).items,
        listStages: empty,
        listOpenStages: empty,
        openStageWorktrees: empty,
        closeOutShipTaskStage: empty,
        cursorLifecycleForSession: empty,
        keyedStageHistory: empty,
      },
      async (_project, changeId) => {
        if (changeId === failed.change.id) throw new Error('The tree could not be read.')
        return { branch: 'recovered-branch', worktree: '/trees/recovered' }
      },
    )
    const name = (await client.listLifecycleFlows({ projectId, session: owner }, target)).items[0]!
      .project
    expect(await lookup.closeOutShipTaskStage(owner, name, 'recovered-branch')).toMatchObject([
      { id: match.change.number },
    ])
    await expect(lookup.closeOutShipTaskStage(owner, name, 'no-match')).rejects.toThrow(
      'The tree could not be read.\nRun',
    )
  })
}
