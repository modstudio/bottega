import { expect, test } from 'bun:test'
import { LIFECYCLE_CHANGES_PAGE_LIMIT } from '../../../shared/record-paging-contract.ts'
import {
  LifecycleLeaseHeldError,
  type RecordLifecycleClient,
} from './record-api-client-lifecycle.ts'

const machine = 'contract-machine'
const session = 'contract-owner'
const target = { destinationSpaceId: '' }

export function lifecycleClientContract(
  client: () => RecordLifecycleClient,
  project: () => string,
  expire: (id: string) => void,
) {
  const open = () => client().openLifecycleFlow({ projectId: project(), session, machine }, target)

  test('two opens get numbers and the first lease, and a task has only one open flow', async () => {
    const [flow, second] = await Promise.all([open(), open()])
    expect(flow.number).not.toBeNull()
    expect(flow.number).not.toBe(second.number)
    expect(flow).toMatchObject({
      taskKey: null,
      kind: null,
      currentStage: 'explore',
      epoch: 1,
      ownerSession: session,
    })
    expect(flow.currentAt).not.toBeNull()
    const assignment = { session, epoch: 1, taskKey: 'DEV-CONTRACT-FLOW', kind: 'fix' as const }
    expect(
      await client().assignLifecycleFlow({ ...assignment, id: flow.id }, target),
    ).toMatchObject({
      number: flow.number,
      taskKey: assignment.taskKey,
      kind: 'fix',
      currentStage: 'open',
    })
    await expect(
      client().assignLifecycleFlow({ ...assignment, id: second.id }, target),
    ).rejects.toMatchObject({
      code: 'lifecycle_task_has_flow',
      message: expect.stringContaining(`change show ${assignment.taskKey}`),
    })
  })

  lifecycleFenceContract(client, open, expire)
  lifecycleChildrenContract(client, project, open, expire)
}

function lifecycleFenceContract(
  client: () => RecordLifecycleClient,
  open: () => ReturnType<RecordLifecycleClient['openLifecycleFlow']>,
  expire: (id: string) => void,
) {
  test('explore needs a task to advance, and a live lease fences current and stage writes', async () => {
    const flow = await open()
    const fence = { id: flow.id, session, epoch: flow.epoch }
    const write = { session, epoch: flow.epoch, attempt: 1, status: 'done' } as const
    expect(
      await client().writeLifecycleAttempt(flow.id, { ...write, stage: 'explore' }, target),
    ).toMatchObject({ stage: 'explore' })
    await expect(
      client().writeLifecycleAttempt(flow.id, { ...write, stage: 'open' }, target),
    ).rejects.toMatchObject({ code: 'lifecycle_task_required' })
    expect(await client().makeLifecycleFlowCurrent(fence, target)).toMatchObject({
      id: flow.id,
      currentAt: expect.any(String),
    })
    await client().assignLifecycleFlow(
      { ...fence, taskKey: 'DEV-CONTRACT-STAGES', kind: 'fix' },
      target,
    )
    for (const stage of ['implement', 'plan'] as const)
      await client().writeLifecycleAttempt(flow.id, { ...write, stage }, target)
    expect(await client().getLifecycleChange(flow.id, target)).toMatchObject({
      currentStage: 'implement',
    })

    const take = { session: 'contract-successor', machine, ttlSeconds: 60 }
    const held = await client()
      .takeLifecycleLease(flow.id, take, target)
      .catch((error: unknown) => error)
    expect(held).toBeInstanceOf(LifecycleLeaseHeldError)
    expect(held).toMatchObject({ ownerSession: session, leaseUntil: flow.leaseUntil })

    expire(flow.id)
    await expect(
      client().writeLifecycleAttempt(flow.id, { ...write, stage: 'review' }, target),
    ).rejects.toMatchObject({ code: 'lifecycle_write_fenced' })
    await expect(client().makeLifecycleFlowCurrent(fence, target)).rejects.toMatchObject({
      code: 'lifecycle_conflict',
    })
    expect(await client().takeLifecycleLease(flow.id, take, target)).toMatchObject({ epoch: 2 })
    await expect(
      client().writeLifecycleAttempt(flow.id, { ...write, epoch: 2, stage: 'review' }, target),
    ).rejects.toMatchObject({ code: 'lifecycle_write_fenced' })

    await expect(
      client().writeLifecycleAttempt(flow.id, { ...write, stage: 'review' }, target),
    ).rejects.toMatchObject({ code: 'lifecycle_write_fenced' })
    expect(await client().getLifecycleChange(flow.id, target)).toMatchObject({
      currentStage: 'implement',
      currentAt: null,
    })
    expect(
      await client().makeLifecycleFlowCurrent(
        { ...fence, session: take.session, epoch: 2 },
        target,
      ),
    ).toMatchObject({ currentAt: expect.any(String) })
    expect(await client().takeLifecycleLease(flow.id, take, target)).toMatchObject({ epoch: 3 })
    await expect(
      client().writeLifecycleAttempt(
        flow.id,
        { ...write, session: take.session, epoch: 2, stage: 'review' },
        target,
      ),
    ).rejects.toMatchObject({ code: 'lifecycle_write_fenced' })
  })
}

function lifecycleChildrenContract(
  client: () => RecordLifecycleClient,
  project: () => string,
  open: () => ReturnType<RecordLifecycleClient['openLifecycleFlow']>,
  expire: (id: string) => void,
) {
  test('claims are machine-fenced and close refuses resources that remain', async () => {
    const flow = await open()
    const fence = { session, epoch: flow.epoch }
    const tree = await client().writeLifecycleResourceIntent(
      flow.id,
      {
        ...fence,
        machine,
        kind: 'tree',
        path: '/tmp/contract-tree',
        desired: 'present',
        observed: 'present',
      },
      target,
    )
    await expect(
      client().closeLifecycleChange(flow.id, { ...fence, outcome: 'done' }, target),
    ).rejects.toThrow('lifecycle change still owns tree /tmp/contract-tree')
    expire(flow.id)
    expect(await client().releaseLifecycleLease(flow.id, fence, target)).toEqual({ released: true })
    const claim = { holderKind: 'attempt', holderId: 'contract-attempt', machine } as const
    await expect(
      client().takeLifecycleClaim(tree.id, { ...claim, machine: 'wrong-machine' }, target),
    ).rejects.toMatchObject({ code: 'lifecycle_claim_wrong_machine' })
    const first = await client().takeLifecycleClaim(tree.id, claim, target)
    expect(await client().takeLifecycleClaim(tree.id, claim, target)).toEqual(first)
    expect((await client().listLifecycleClaims({ resourceId: tree.id }, target)).items).toEqual([
      first,
    ])
    await expect(
      client().clearLifecycleClaim(first.id, { machine: 'wrong-machine' }, target),
    ).rejects.toMatchObject({ code: 'lifecycle_claim_wrong_machine' })
    const cleared = await client().clearLifecycleClaim(first.id, { machine }, target)
    expect(await client().clearLifecycleClaim(first.id, { machine }, target)).toEqual(cleared)
    expect((await client().listLifecycleClaims({ resourceId: tree.id }, target)).items).toEqual([])
  })

  test('a full change page carries a cursor that reaches the next page', async () => {
    const input = { projectId: project(), taskKey: 'DEV-PAGED' }
    const opened = []
    for (let index = 0; index <= LIFECYCLE_CHANGES_PAGE_LIMIT; index += 1)
      opened.push(await client().openLifecycleChange({ ...input, mode: 'default' }, target))
    const first = await client().listLifecycleChanges(input, target)
    expect(first.items).toEqual(opened.slice(0, -1))
    expect(first.nextCursor).toBe(opened.at(-2)!.id)
    expect(
      await client().listLifecycleChanges(
        { ...input, after: first.nextCursor!.toUpperCase() },
        target,
      ),
    ).toEqual({ items: opened.slice(-1), nextCursor: null })
    await expect(
      client().listLifecycleChanges({ ...input, after: 'not-a-cursor' }, target),
    ).rejects.toMatchObject({ status: 400 })
  })
}
