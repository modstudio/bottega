import type { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { LIFECYCLE_CHANGES_PAGE_LIMIT } from '../../../shared/record-paging-contract.ts'
import { closeFinishedChange } from '../lifecycle/change-close.ts'
import { lifecycleService } from '../lifecycle/lifecycle-service.ts'
import { flowBackContract } from '../workflow/flow-back-contract.fixture.ts'
import { flowCommandContract } from '../workflow/flow-command-contract.fixture.ts'
import { flowComposeContract } from '../workflow/flow-compose-contract.fixture.ts'
import { flowCursorContract } from '../workflow/flow-cursor-contract.fixture.ts'
import { flowQuestionContract } from '../workflow/flow-question-contract.fixture.ts'
import {
  flowTextContract,
  type HostedFlowTextFixture,
} from '../workflow/flow-text-contract.fixture.ts'
import { lifecycleConversionContract } from './lifecycle-conversion-contract.fixture.ts'
import { lifecycleFlowListContract } from './lifecycle-flow-list-contract.fixture.ts'
import { lifecycleFlowTreeContract } from './lifecycle-flow-tree-contract.fixture.ts'
import { lifecycleMoveContract } from './lifecycle-move-contract.fixture.ts'
import { lifecycleRunBorrowingContract } from './lifecycle-run-borrowing-contract.fixture.ts'
import {
  LifecycleLeaseHeldError,
  type RecordLifecycleClient,
} from './record-api-client-lifecycle.ts'
import type { RecordQuestionClient } from './record-api-client-question.ts'

const machine = 'contract-machine'
const session = 'contract-owner'
const target = { destinationSpaceId: '' }

async function expectRefusal(
  result: Promise<unknown>,
  status: number,
  code: string | null,
  message: string,
) {
  await expect(result).rejects.toMatchObject({ status, code, message })
}

export function lifecycleClientContract(
  client: () => RecordLifecycleClient,
  project: () => string,
  expire: (id: string) => void,
  setFailureTime: (id: string, updatedAt: string) => void,
  seed: Parameters<typeof lifecycleMoveContract>[3],
  fault: Parameters<typeof lifecycleMoveContract>[4],
  localDatabase?: () => Database,
  hostedQuestions?: RecordQuestionClient,
  hostedText?: HostedFlowTextFixture,
  seedConversion?: Parameters<typeof lifecycleConversionContract>[3],
) {
  const open = () => client().openLifecycleFlow({ projectId: project(), session, machine }, target)

  test('two opens get numbers and the first lease, and a task has only one open flow', async () => {
    const [flow, second] = await Promise.all([open(), open()])
    expect(flow.number).not.toBeNull()
    expect(flow.number).not.toBe(second.number)
    expect(
      await client().listLifecycleChanges({ projectId: project(), number: second.number! }, target),
    ).toMatchObject({ items: [{ id: second.id }], nextCursor: null })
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
    await expectRefusal(
      client().assignLifecycleFlow({ ...assignment, id: second.id }, target),
      409,
      'lifecycle_task_has_flow',
      `the task already has open flow ${flow.number}\n${PLATFORM_SLUG} change show ${assignment.taskKey}`,
    )
  })

  if (seedConversion) lifecycleConversionContract(client, project, seed, seedConversion, fault)
  lifecycleInputContract(client, project, open, setFailureTime)
  lifecycleFenceContract(client, open, expire)
  tasklessFlowCloseContract(client, open, expire)
  lifecycleChildrenContract(client, project, open, expire)
  lifecycleConflictContract(client, open)
  lifecycleFlowListContract(client, project, seed)
  lifecycleFlowTreeContract(client, project, seed)
  lifecycleRunBorrowingContract(localDatabase ? null : client, project, seed)
  lifecycleMoveContract(client, project, expire, seed, fault)
  flowCursorContract(client, project, seed)
  flowBackContract({
    client,
    projectId: project,
    seed,
    local: localDatabase,
    questions: hostedQuestions,
    fault,
  })
  flowCommandContract(
    () => ({ ...client(), ...hostedText, ...hostedQuestions }),
    project,
    seed,
    expire,
    localDatabase ? 'local' : 'hosted',
    localDatabase,
  )
  flowComposeContract(
    () => ({ ...client(), ...hostedText, ...hostedQuestions }),
    project,
    seed,
    expire,
    localDatabase,
  )
  flowTextContract({ client, projectId: project, seed, local: localDatabase, hosted: hostedText })
  flowQuestionContract({
    client,
    project,
    seed,
    expire,
    fault,
    local: localDatabase,
    hosted: hostedQuestions,
  })
}

function tasklessFlowCloseContract(
  client: () => RecordLifecycleClient,
  open: () => ReturnType<RecordLifecycleClient['openLifecycleFlow']>,
  expire: (id: string) => void,
) {
  test.each([
    ['finished', 'done'],
    ['dropped', 'abandoned'],
    ['never started', 'abandoned'],
    ['open step', null],
    ['live holder', null],
    ['resource left', null],
  ] as const)(
    'a taskless flow closes only with finish evidence and no holds (%s)',
    async (scenario, outcome) => {
      const flow = await open()
      const service = lifecycleService(client())
      const fence = { session, epoch: flow.epoch }
      const selector = { changeId: flow.id }
      const step = { ...fence, stage: 'explore', attempt: 1 } as const
      if (scenario === 'finished' || scenario === 'dropped' || scenario === 'open step') {
        await service.writeAttempt(flow.id, { ...step, status: 'running' }, target)
        if (scenario !== 'open step')
          await service.writeAttempt(
            flow.id,
            {
              ...step,
              status: scenario === 'dropped' ? 'failed' : 'done',
              endedAt: new Date().toISOString(),
            },
            target,
          )
      }
      if (scenario === 'resource left')
        await service.writeResourceIntent(
          flow.id,
          {
            ...fence,
            machine,
            kind: 'tree',
            desired: 'present',
            observed: 'present',
            path: '/tmp/flow-close-contract',
          },
          target,
        )
      if (scenario !== 'live holder') expire(flow.id)
      const closer = scenario === 'live holder' ? session : 'contract-closer'
      const result = await closeFinishedChange(
        {
          read: async () => ({
            change: await service.get(flow.id, target),
            attempts: new Map(),
            flowAttempts: await service.attempts(selector, target),
            resources: await service.resources(selector, target),
            liveRuns: [],
            openCursors: [],
            machine,
            session: closer,
            now: Date.now(),
            branch: null,
            disposed: false,
            taskCategory: 'unreadable',
          }),
          take: (owner) =>
            service.takeLease(flow.id, { session: owner, machine, ttlSeconds: 60 }, target),
          release: (owner, epoch) =>
            service.releaseLease(flow.id, { session: owner, epoch }, target),
          close: (write) => service.close(flow.id, write, target),
        },
        false,
      )
      expect(result.kind === 'close' ? result.outcome : null).toBe(outcome)
      expect((await service.get(flow.id, target)).outcome).toBe(outcome)
    },
  )
}

function lifecycleInputContract(
  client: () => RecordLifecycleClient,
  project: () => string,
  open: () => ReturnType<RecordLifecycleClient['openLifecycleFlow']>,
  setFailureTime: (id: string, updatedAt: string) => void,
) {
  test('an excessive lease take or renewal leaves the lease and epoch unchanged', async () => {
    const flow = await open()
    const ttlSeconds = 901
    const snapshot = { leaseUntil: flow.leaseUntil, epoch: flow.epoch }
    await expectRefusal(
      client().takeLifecycleLease(flow.id, { session, machine, ttlSeconds }, target),
      422,
      null,
      'invalid lease body',
    )
    expect(await client().getLifecycleChange(flow.id, target)).toMatchObject(snapshot)
    await expectRefusal(
      client().renewLifecycleLease(flow.id, { session, epoch: flow.epoch, ttlSeconds }, target),
      422,
      null,
      'invalid lease body',
    )
    expect(await client().getLifecycleChange(flow.id, target)).toMatchObject(snapshot)
  })

  test('an empty session is refused before a flow opens', async () => {
    const input = { projectId: project() }
    const before = await client().listLifecycleChanges(input, target)
    await expectRefusal(
      client().openLifecycleFlow({ ...input, session: '', machine }, target),
      422,
      null,
      'invalid lifecycle flow body',
    )
    expect(await client().listLifecycleChanges(input, target)).toEqual(before)
  })

  test('the stage failure window includes later fractions of the starting second', async () => {
    const flow = await open()
    await client().assignLifecycleFlow(
      { id: flow.id, session, epoch: flow.epoch, taskKey: 'DEV-CONTRACT-FAILURES', kind: 'fix' },
      target,
    )
    const failure = await client().writeLifecycleAttempt(
      flow.id,
      { session, epoch: flow.epoch, stage: 'explore', attempt: 1, status: 'failed' },
      target,
    )
    const second = new Date(Math.floor(Date.now() / 1000) * 1000 - 1000).toISOString()
    setFailureTime(failure.id, second.replace('.000Z', '.500Z'))
    expect(
      await client().listLifecycleStageFailures(
        { projectId: project(), since: second.replace('.000Z', 'Z') },
        target,
      ),
    ).toContainEqual({ stage: 'explore', failed: 1 })
  })

  test('a stage failure query outside the window is refused', async () => {
    await expectRefusal(
      client().listLifecycleStageFailures(
        { projectId: project(), since: '2000-01-01T00:00:00Z' },
        target,
      ),
      400,
      null,
      'since is required and must be an ISO timestamp no more than 90 days ago',
    )
  })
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
    await expectRefusal(
      client().writeLifecycleAttempt(flow.id, { ...write, stage: 'open' }, target),
      409,
      'lifecycle_task_required',
      `a task key is required after explore\n${PLATFORM_SLUG} change show ${flow.id}`,
    )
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
    expect(held).toMatchObject({
      ownerSession: session,
      leaseUntil: flow.leaseUntil,
      message: `lifecycle lease is held by session ${session} until ${flow.leaseUntil}`,
    })

    expire(flow.id)
    const fenced = (operation: Promise<unknown>) =>
      expectRefusal(
        operation,
        409,
        'lifecycle_write_fenced',
        `lifecycle write lost its lease or requested a disallowed transition\n${PLATFORM_SLUG} change show DEV-CONTRACT-STAGES`,
      )
    await fenced(client().writeLifecycleAttempt(flow.id, { ...write, stage: 'review' }, target))
    await expectRefusal(
      client().makeLifecycleFlowCurrent(fence, target),
      409,
      'lifecycle_conflict',
      `the flow is not eligible for this write with the supplied lease\n${PLATFORM_SLUG} change show ${flow.id}`,
    )
    expect(await client().takeLifecycleLease(flow.id, take, target)).toMatchObject({ epoch: 2 })
    await fenced(
      client().writeLifecycleAttempt(flow.id, { ...write, epoch: 2, stage: 'review' }, target),
    )

    await fenced(client().writeLifecycleAttempt(flow.id, { ...write, stage: 'review' }, target))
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
    await fenced(
      client().writeLifecycleAttempt(
        flow.id,
        { ...write, session: take.session, epoch: 2, stage: 'review' },
        target,
      ),
    )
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
    await expectRefusal(
      client().closeLifecycleChange(flow.id, { ...fence, outcome: 'done' }, target),
      409,
      null,
      `lifecycle change still owns tree /tmp/contract-tree\n${PLATFORM_SLUG} change reconcile ${flow.id}`,
    )
    expire(flow.id)
    expect(await client().releaseLifecycleLease(flow.id, fence, target)).toEqual({ released: true })
    const claim = { holderKind: 'attempt', holderId: 'contract-attempt', machine } as const
    await expectRefusal(
      client().takeLifecycleClaim(tree.id, { ...claim, machine: 'wrong-machine' }, target),
      409,
      'lifecycle_claim_wrong_machine',
      `lifecycle claim belongs to another machine\nrun ${PLATFORM_SLUG} change reconcile ${flow.id} on ${machine}`,
    )
    const first = await client().takeLifecycleClaim(tree.id, claim, target)
    expect(await client().takeLifecycleClaim(tree.id, claim, target)).toEqual(first)
    expect((await client().listLifecycleClaims({ resourceId: tree.id }, target)).items).toEqual([
      first,
    ])
    await expectRefusal(
      client().clearLifecycleClaim(first.id, { machine: 'wrong-machine' }, target),
      409,
      'lifecycle_claim_wrong_machine',
      `lifecycle claim belongs to another machine\nrun ${PLATFORM_SLUG} change reconcile ${flow.id} on ${machine}`,
    )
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
    await expectRefusal(
      client().listLifecycleChanges({ ...input, after: 'not-a-cursor' }, target),
      400,
      null,
      'invalid lifecycle change list query',
    )
  })
}

function lifecycleConflictContract(
  client: () => RecordLifecycleClient,
  open: () => ReturnType<RecordLifecycleClient['openLifecycleFlow']>,
) {
  test('an attempt can reuse its own key, and another attempt receives a named refusal', async () => {
    const flow = await open()
    const write = {
      session,
      epoch: flow.epoch,
      stage: 'explore',
      attempt: 1,
      status: 'running',
      idempotencyKey: 'contract-attempt-key',
    } as const
    const first = await client().writeLifecycleAttempt(flow.id, write, target)
    expect(
      await client().writeLifecycleAttempt(flow.id, { ...write, status: 'done' }, target),
    ).toMatchObject({
      id: first.id,
      idempotencyKey: write.idempotencyKey,
    })
    await expectRefusal(
      client().writeLifecycleAttempt(flow.id, { ...write, attempt: 2 }, target),
      409,
      'lifecycle_idempotency_key_used',
      `lifecycle idempotency key is held by explore attempt 1\n${PLATFORM_SLUG} change show ${flow.id}`,
    )
    expect(
      (await client().listLifecycleAttempts({ changeId: flow.id }, target)).items,
    ).toHaveLength(1)
  })

  test('a child cannot reference a missing parent or a parent from another change', async () => {
    const flow = await open()
    const other = await open()
    const fence = { session, machine, epoch: flow.epoch }
    const tree = await client().writeLifecycleResourceIntent(
      other.id,
      { ...fence, epoch: other.epoch, kind: 'tree', desired: 'present', observed: 'present' },
      target,
    )
    for (const parentId of [tree.id, flow.id]) {
      await expectRefusal(
        client().writeLifecycleResourceIntent(
          flow.id,
          {
            ...fence,
            kind: 'ports',
            name: 'ports',
            parentId,
            desired: 'present',
            observed: 'unknown',
          },
          target,
        ),
        409,
        'lifecycle_resource_parent_missing',
        `lifecycle resource parent does not belong to this change\n${PLATFORM_SLUG} change show ${flow.id}`,
      )
    }
    expect((await client().listLifecycleResources({ changeId: flow.id }, target)).items).toEqual([])
  })
}
