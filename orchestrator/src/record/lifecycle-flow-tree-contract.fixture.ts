import { expect, test } from 'bun:test'
import { type LifecycleFlowPin, numberedFlowBranch } from '../../../shared/lifecycle-contract.ts'
import type { RecordLifecycleClient } from './record-api-client-lifecycle.ts'

const session = 'flow-tree-contract'
const machine = 'flow-tree-machine'
const destination = { destinationSpaceId: '' }

export function lifecycleFlowTreeContract(
  client: () => RecordLifecycleClient,
  projectId: () => string,
  seed: () => LifecycleFlowPin,
) {
  const open = async () => {
    const store = client()
    const flow = await store.openLifecycleFlow(
      { projectId: projectId(), session, machine },
      destination,
    )
    const fence = { session, epoch: flow.epoch }
    return { store, flow, fence }
  }

  test('only a pinned flow can provision without a task and its stage stays explore', async () => {
    const { store, flow, fence } = await open()
    const attempt = { ...fence, stage: 'provision' as const, status: 'done' as const, attempt: 1 }
    const provision = (input = attempt) => store.writeLifecycleAttempt(flow.id, input, destination)
    await expect(provision()).rejects.toMatchObject({ status: 409 })
    await store.moveLifecycleFlow(
      flow.id,
      {
        ...fence,
        pin: seed(),
        open: { step: 'explore-first', stage: 'explore', idempotencyKey: 'explore-first' },
      },
      destination,
    )
    await expect(
      store.writeLifecycleAttempt(flow.id, { ...attempt, stage: 'implement' }, destination),
    ).rejects.toMatchObject({ status: 409 })
    expect(await provision()).toMatchObject({ stage: 'provision', step: null })
    expect(await store.getLifecycleChange(flow.id, destination)).toMatchObject({
      taskKey: null,
      currentStage: 'explore',
    })
    expect(
      await store.assignLifecycleFlow(
        {
          ...fence,
          id: flow.id,
          taskKey: 'DEV-FLOW-TREE-PROVISION',
          kind: 'fix',
        },
        destination,
      ),
    ).toMatchObject({ currentStage: 'open' })
  })

  branchRenameContract(open, seed)
}

function branchRenameContract(
  open: () => Promise<{
    store: RecordLifecycleClient
    flow: Awaited<ReturnType<RecordLifecycleClient['openLifecycleFlow']>>
    fence: { session: string; epoch: number }
  }>,
  seed: () => LifecycleFlowPin,
) {
  test('the flow tree branch update is fenced and idempotent and preserves children', async () => {
    const { store, flow, fence } = await open()
    await store.moveLifecycleFlow(
      flow.id,
      {
        ...fence,
        pin: seed(),
        open: { step: 'explore-first', stage: 'explore', idempotencyKey: 'explore-first' },
      },
      destination,
    )
    const from = numberedFlowBranch(flow.number!, flow.id)
    const key = 'DEV-FLOW-TREE-RENAME'
    const to = `${key}-orch-${flow.id}`
    const write = { ...fence, machine, observed: 'present' as const }
    const tree = await store.writeLifecycleResourceIntent(
      flow.id,
      {
        ...write,
        kind: 'tree',
        path: `/fixture/${flow.id}`,
        branch: from,
        desired: 'present',
      },
      destination,
    )
    const child = await store.writeLifecycleResourceIntent(
      flow.id,
      {
        ...write,
        kind: 'ports',
        name: 'ports',
        parentId: tree.id,
        desired: 'present',
      },
      destination,
    )
    const rename = (source: string, branch: string, epoch = fence.epoch) =>
      store.writeLifecycleResourceObservation(
        tree.id,
        {
          ...write,
          epoch,
          renameBranch: { from: source, to: branch },
        },
        destination,
      )
    await expect(rename(from, to)).rejects.toMatchObject({ code: 'lifecycle_resource_conflict' })
    await store.assignLifecycleFlow(
      { ...fence, id: flow.id, taskKey: key, kind: 'fix' },
      destination,
    )
    await expect(rename(from, to, fence.epoch + 1)).rejects.toMatchObject({
      code: 'lifecycle_resource_fenced',
    })
    await expect(rename('wrong', to)).rejects.toMatchObject({ code: 'lifecycle_resource_conflict' })
    const saved = await rename(from, to)
    expect(saved).toMatchObject({ id: tree.id, branch: to, path: tree.path })
    expect(await rename(from, to)).toEqual(saved)
    await expect(rename(from, 'different')).rejects.toMatchObject({
      code: 'lifecycle_resource_conflict',
    })
    expect((await store.listLifecycleResources({ changeId: flow.id }, destination)).items).toEqual(
      expect.arrayContaining([saved, child]),
    )
  })
}
