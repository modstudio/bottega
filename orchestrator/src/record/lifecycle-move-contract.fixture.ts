import { expect, test } from 'bun:test'
import type { LifecycleFlowMove, LifecycleFlowPin } from '../../../shared/lifecycle-contract.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import type { RecordLifecycleClient } from './record-api-client-lifecycle.ts'

const session = 'move-fixture-owner'
const machine = 'move-fixture-machine'
const holder = { session, epoch: 1 }
const destination = { destinationSpaceId: '' }
const at = '2026-12-25T12:00:00.000Z'
const step = (key: string) => ({ stage: 'explore' as const, step: key, idempotencyKey: key })
const text = (id: string) => ({
  id,
  target: 'open',
  stepOrdinal: 0,
  stepSlug: 'first-step',
  body: 'proof',
  createdAt: at,
})
const copy = (workflowTextRecordId: string) => ({
  id: newRecordId(),
  target: 'open',
  workflowTextRecordId,
  taskDocumentReference: 'DEV-3130/1',
  copiedAt: at,
})
const obligation = (id: string) => ({
  id,
  target: 'open',
  stepOrdinal: 0,
  stepSlug: 'first-step',
  floor: 'proof',
  reason: 'required',
  requirePullRequest: false,
  expectedExitCode: 0,
  expectedStatus: 'done',
  floorDeferrable: true,
  sessionId: session,
  createdAt: at,
  operatorRuling: false,
})

const satisfaction = (id: string) => ({
  id,
  satisfiedAt: at,
  satisfiedStepOrdinal: 1,
  satisfiedStepSlug: 'second-step',
  satisfiedEvidence: ['proof'],
})
const abandonment = (id: string) => ({ id, abandonedAt: at, abandonedReason: 'abandoned' })

function moveSetup(
  client: () => RecordLifecycleClient,
  project: () => string,
  seed: () => LifecycleFlowPin,
) {
  return async () => {
    const pin = seed()
    const store = client()
    const flow = await store.openLifecycleFlow(
      { projectId: project(), session, machine },
      destination,
    )
    const move = (body: Omit<LifecycleFlowMove, 'session' | 'epoch'>) =>
      store.moveLifecycleFlow(flow.id, { ...holder, ...body }, destination)
    const assign = () =>
      store.assignLifecycleFlow(
        { id: flow.id, ...holder, taskKey: `DEV-MOVE-${flow.id}`, kind: 'feature' },
        destination,
      )
    const obligations = () => store.listLifecycleObligations({ changeId: flow.id }, destination)
    const texts = (after?: string) =>
      store.listLifecycleStepTexts({ changeId: flow.id, after }, destination)
    const snapshot = async () => ({
      position: await move({}),
      attempts: await store.listLifecycleAttempts({ changeId: flow.id }, destination),
      obligations: await obligations(),
      texts: await texts(),
    })
    return { pin, store, flow, move, assign, obligations, texts, snapshot }
  }
}

type Setup = ReturnType<typeof moveSetup>
type Fault = (table: string, verb: string) => () => void

export function lifecycleMoveContract(
  client: () => RecordLifecycleClient,
  project: () => string,
  expire: (id: string) => void,
  seed: () => LifecycleFlowPin,
  fault: Fault,
) {
  const setup = moveSetup(client, project, seed)
  transitions(setup)
  refusedTransitions(setup)
  removedTexts(setup)
  legacyKeys(setup)
  settledObligations(setup)
  forwardStages(setup)
  laterPages(setup)
  rollback(setup, fault)
  recordedOutputs(setup, fault)
  replacedQuestion(setup)
  fencing(setup, expire)
  copyOwnership(setup)
  roundTransitions(setup, fault)
}

function transitions(setup: Setup) {
  test('moves a pinned flow through wait, answer, next step and abandonment', async () => {
    const { pin, move, store, flow, obligations, texts, snapshot } = await setup()
    const textId = newRecordId()
    const obligationId = newRecordId()
    await expect(move({ open: step('first-step') })).rejects.toMatchObject({
      code: 'lifecycle_flow_not_open',
    })
    const legacy = await store.writeLifecycleAttempt(
      flow.id,
      { ...holder, stage: 'explore', attempt: 1, status: 'done' },
      destination,
    )
    const first = {
      pin,
      open: step('first-step'),
      texts: { add: [text(textId)] },
      obligations: { add: [obligation(obligationId)] },
    }
    const started = await move(first)
    const attemptId = started.attempt!.id
    expect(started.change.workflowVersionId).toBe(pin.workflowVersionId)
    expect(started.attempt!.attempt).toBe(legacy.attempt + 1)
    await expect(
      store.writeLifecycleAttempt(
        flow.id,
        { ...holder, stage: 'explore', attempt: started.attempt!.attempt, status: 'done' },
        destination,
      ),
    ).rejects.toMatchObject({ code: 'lifecycle_step_stale' })
    await expect(move({ open: step('second-step') })).rejects.toMatchObject({
      code: 'lifecycle_step_open',
    })
    const wait = { attemptId, name: 'approval', payload: { question: 'Proceed?' } }
    const parked = await move({ wait })
    expect(parked.attempt?.waitPayload).toEqual(wait.payload)
    expect(await move({ wait })).toEqual(parked)
    await expect(move({ wait: { ...wait, name: 'different' } })).rejects.toMatchObject({
      code: 'lifecycle_step_stale',
    })
    const resume = { attemptId, outputs: { answer: 'yes' } }
    expect((await move({ resume })).attempt).toMatchObject({
      status: 'running',
      outputs: resume.outputs,
      waitName: null,
    })
    const close = { attemptId, status: 'done' as const, outputs: resume.outputs, endedAt: at }
    const textCopy = { ...copy(textId), target: attemptId }
    const second = await move({
      close,
      open: step('second-step'),
      obligations: { satisfy: [satisfaction(obligationId)] },
      texts: { remove: [textId] },
      copies: [textCopy],
    })
    expect(second.attempt!.step).toBe('second-step')
    expect((await obligations()).items).toMatchObject([
      { id: obligationId, stageAttemptId: attemptId, satisfiedEvidence: ['proof'] },
    ])
    expect((await texts()).items).toMatchObject([
      { id: textId, body: '', copy: { taskDocumentReference: textCopy.taskDocumentReference } },
    ])
    const before = await snapshot()
    expect(await move(first)).toEqual(second)
    expect(await move({ close })).toEqual(second)
    await expect(
      move({ open: { ...step('wrong-step'), idempotencyKey: first.open.idempotencyKey } }),
    ).rejects.toMatchObject({ code: 'lifecycle_idempotency_key_used' })
    expect(await snapshot()).toEqual(before)
    const abandoned = await move({
      close: {
        attemptId: second.attempt!.id,
        status: 'failed',
        outputs: { reason: 'abandoned' },
        endedAt: at,
      },
    })
    expect(abandoned.attempt).toBeNull()
    expect(
      await store.closeLifecycleChange(flow.id, { ...holder, outcome: 'abandoned' }, destination),
    ).toEqual({ kind: 'ok' })
  })
}

function refusedTransitions(setup: Setup) {
  test('a failed close with an open preserves the furthest stage unless explicitly reset', async () => {
    const { pin, move, assign } = await setup()
    await assign()
    const started = await move({
      pin,
      open: { ...step('first-step'), stage: 'implement' },
    })
    const close = {
      attemptId: started.attempt!.id,
      status: 'failed' as const,
      outputs: [],
      endedAt: at,
    }
    const next = await move({ close, open: { ...step('second-step'), stage: 'plan' } })
    expect(next.change.currentStage).toBe('implement')

    const reset: Omit<LifecycleFlowMove, 'session' | 'epoch'> = {
      close: { ...close, attemptId: next.attempt!.id },
      open: { ...step('third-step'), stage: 'plan', resetStage: true },
    }
    const reopened = await move(reset)
    expect(reopened.change.currentStage).toBe('plan')
    expect(await move(reset)).toEqual(reopened)
  })

  test('a running step takes no answer and a waiting step cannot be done', async () => {
    const { pin, move, snapshot } = await setup()
    const { attempt } = await move({ pin, open: step('first-step') })
    const attemptId = attempt!.id
    const running = await snapshot()
    await expect(
      move({ resume: { attemptId, outputs: { answer: 'early' } } }),
    ).rejects.toMatchObject({ code: 'lifecycle_step_stale' })
    expect(await snapshot()).toEqual(running)
    await move({ wait: { attemptId, name: 'approval', payload: null } })
    const waiting = await snapshot()
    const close = { attemptId, status: 'done' as const, outputs: [], endedAt: at }
    await expect(move({ close, open: step('second-step') })).rejects.toMatchObject({
      code: 'lifecycle_step_stale',
    })
    expect(await snapshot()).toEqual(waiting)
  })
}

function removedTexts(setup: Setup) {
  test('a copied text that was removed stays removed and keeps its id', async () => {
    const { pin, move, snapshot } = await setup()
    const id = newRecordId()
    const removal = { add: [text(id)], remove: [id] }
    const started = await move({
      pin,
      open: step('first-step'),
      texts: removal,
      copies: [copy(id)],
    })
    const removed = await snapshot()
    for (const texts of [
      { remove: [id] },
      { add: [{ ...text(id), body: 'changed', target: started.attempt!.id }] },
    ])
      expect(await move({ texts })).toEqual(started)
    expect(await snapshot()).toEqual(removed)
    const other = await setup()
    const first = await other.move({ pin: other.pin, open: step('first-step') })
    const untouched = await other.snapshot()
    await expect(
      other.move({ texts: { add: [{ ...text(id), target: first.attempt!.id }] } }),
    ).rejects.toMatchObject({ code: 'lifecycle_idempotency_key_used' })
    expect(await other.snapshot()).toEqual(untouched)
  })
}

function legacyKeys(setup: Setup) {
  test('a key written before the pin is never taken for a workflow step', async () => {
    const { pin, move, store, flow, assign, snapshot } = await setup()
    await assign()
    const open = { ...step('requirements'), stage: 'plan' as const }
    const write = (status: 'running' | 'done') =>
      store.writeLifecycleAttempt(flow.id, { ...holder, ...open, attempt: 1, status }, destination)
    await write('running')
    const before = await snapshot()
    await expect(move({ pin, open })).rejects.toMatchObject({ code: 'lifecycle_step_open' })
    await write('done')
    await expect(move({ pin, open })).rejects.toMatchObject({
      code: 'lifecycle_idempotency_key_used',
    })
    expect((await snapshot()).position.change.workflowVersionId).toBeNull()
    expect(before.position.attempt).toBeNull()
  })
}

function settledObligations(setup: Setup) {
  test('a settled obligation is final and an exact repeat changes nothing', async () => {
    const { pin, move, snapshot } = await setup()
    const [met, dropped] = [newRecordId(), newRecordId()]
    await move({
      pin,
      open: step('first-step'),
      obligations: { add: [obligation(met), obligation(dropped)] },
    })
    const settle = { satisfy: [satisfaction(met)], abandon: [abandonment(dropped)] }
    await move({ obligations: settle })
    const settled = await snapshot()
    expect(await move({ obligations: settle })).toEqual(settled.position)
    for (const obligations of [
      { satisfy: [{ ...satisfaction(met), satisfiedEvidence: ['other'] }] },
      { satisfy: [satisfaction(dropped)] },
      { abandon: [abandonment(met)] },
    ])
      await expect(move({ obligations })).rejects.toMatchObject({ code: 'lifecycle_step_stale' })
    expect(await snapshot()).toEqual(settled)
  })
}

function forwardStages(setup: Setup) {
  test('the current stage only moves forward as steps open', async () => {
    const { pin, move, assign } = await setup()
    await assign()
    const stages = []
    let current: string | undefined
    for (const stage of ['plan', 'review', 'implement'] as const) {
      const close = current && {
        close: { attemptId: current, status: 'done' as const, outputs: [], endedAt: at },
      }
      const { change, attempt } = await move({
        ...(stage === 'plan' ? { pin } : {}),
        ...close,
        open: { ...step(`${stage}-step`), stage },
      })
      current = attempt!.id
      stages.push([attempt!.stage, change.currentStage])
    }
    expect(stages).toEqual([
      ['plan', 'plan'],
      ['review', 'review'],
      ['implement', 'review'],
    ])
  })
}

function laterPages(setup: Setup) {
  test('reads after an id return the later rows, with or without their text', async () => {
    const { pin, move, store, flow, texts } = await setup()
    const [first, second, third] = [newRecordId(), newRecordId(), newRecordId()].sort()
    const add = [first!, second!, third!]
    await move({
      pin,
      open: step('first-step'),
      texts: { add: add.map(text), remove: [second!] },
      copies: [copy(second!)],
      obligations: { add: add.map(obligation) },
    })
    const ids = (page: { items: { id: string }[] }) => page.items.map((item) => item.id)
    expect(ids(await texts())).toEqual(add)
    expect(ids(await texts(first))).toEqual([second!, third!])
    expect(
      ids(await store.listLifecycleObligations({ changeId: flow.id, after: first }, destination)),
    ).toEqual([second!, third!])
  })
}

function rollback(setup: Setup, fault: Fault) {
  test('rolls back all rows when a write fails at any point in a move', async () => {
    const { pin, move, snapshot } = await setup()
    const priorObligation = newRecordId()
    const first = await move({
      pin,
      open: step('first-step'),
      obligations: { add: [obligation(priorObligation)] },
    })
    const original = await snapshot()
    const textId = newRecordId()
    const body = {
      pin: { ...pin, arguments: { replaced: true } },
      close: {
        attemptId: first.attempt!.id,
        status: 'done' as const,
        outputs: ['completed'],
        endedAt: at,
      },
      open: step('second-step'),
      obligations: {
        add: [obligation(newRecordId())],
        abandon: [{ id: priorObligation, abandonedAt: at, abandonedReason: 'replaced' }],
      },
      texts: { add: [text(textId)], remove: [textId] },
      copies: [copy(textId)],
    }
    for (const [table, verb] of [
      ['lifecycle_change', 'UPDATE'],
      ['lifecycle_stage_attempt', 'UPDATE'],
      ['lifecycle_stage_attempt', 'INSERT'],
      ['workflow_obligation', 'INSERT'],
      ['workflow_obligation', 'UPDATE'],
      ['workflow_step_text', 'INSERT'],
      ['workflow_text_copy', 'INSERT'],
      ['workflow_step_text', 'DELETE'],
    ] as const) {
      const restore = fault(table, verb)
      try {
        await expect(move(body)).rejects.toThrow(/forced lifecycle move failure|request failed/i)
      } finally {
        restore()
      }
      expect(await snapshot()).toEqual(original)
    }
    const done = await move(body)
    expect(done.attempt!.step).toBe('second-step')
    expect((await snapshot()).texts.items[0]?.copy?.taskDocumentReference).toBe('DEV-3130/1')
  })
}

function fencing(setup: Setup, expire: (id: string) => void) {
  test('an expired and then displaced holder cannot move the flow', async () => {
    const { pin, move, store, flow } = await setup()
    const first = await move({ pin, open: step('first-step') })
    const changeId = flow.id
    const attempts = () => store.listLifecycleAttempts({ changeId }, destination)
    const before = await attempts()
    const old = { wait: { attemptId: first.attempt!.id, name: 'old', payload: null } }
    expire(changeId)
    await expect(move(old)).rejects.toMatchObject({ code: 'lifecycle_write_fenced' })
    expect(await attempts()).toEqual(before)
    const successor = 'move-takeover'
    const { epoch } = await store.takeLifecycleLease(
      changeId,
      { session: successor, machine, ttlSeconds: 60 },
      destination,
    )
    const [stale, live] = await Promise.allSettled([
      move(old),
      store.moveLifecycleFlow(
        changeId,
        { session: successor, epoch, wait: { ...old.wait, name: 'new' } },
        destination,
      ),
    ])
    expect(stale).toMatchObject({ status: 'rejected', reason: { code: 'lifecycle_write_fenced' } })
    expect(live).toMatchObject({
      status: 'fulfilled',
      value: { attempt: { epoch, waitName: 'new' } },
    })
    expect((await attempts()).items).toHaveLength(1)
  })
}

function copyOwnership(setup: Setup) {
  test('copies are scoped to live source text and keep their first identity', async () => {
    const { pin, move, texts, snapshot } = await setup()
    const id = newRecordId()
    const firstCopy = copy(id)
    const started = await move({
      pin,
      open: step('first-step'),
      texts: { add: [text(id)] },
      copies: [firstCopy],
    })
    const attemptId = started.attempt!.id
    const before = await snapshot()
    const retry = { ...firstCopy, target: attemptId, id: newRecordId() }
    expect(await move({ copies: [retry] })).toEqual(started)
    await expect(
      move({ copies: [{ ...retry, taskDocumentReference: 'DEV-3130/2' }] }),
    ).rejects.toMatchObject({ code: 'lifecycle_idempotency_key_used' })
    await expect(
      move({ copies: [{ ...retry, workflowTextRecordId: newRecordId() }] }),
    ).rejects.toMatchObject({ code: 'lifecycle_step_stale' })
    expect(await snapshot()).toEqual(before)
    await move({ wait: { attemptId, name: 'approval', payload: null } })
    const next = await move({
      resume: { attemptId, outputs: { answer: 'yes' } },
      close: { attemptId, status: 'done', outputs: { result: 'done' }, endedAt: at },
      open: step('second-step'),
      texts: { remove: [id] },
    })
    expect(next.attempt?.step).toBe('second-step')
    expect((await texts()).items[0]).toMatchObject({ id, body: '', copy: { id: firstCopy.id } })
    expect((await texts(id)).items).toEqual([])
  })
}

function recordedOutputs(setup: Setup, fault: Fault) {
  test('record rolls back with pin and preserves status on an exact retry', async () => {
    const { pin, move, snapshot } = await setup()
    const first = await move({ pin, open: step('first-step') })
    const attemptId = first.attempt!.id
    const expectPosition = { attemptId, updatedAt: first.attempt!.updatedAt }
    const input = {
      expect: expectPosition,
      pin: { ...pin, arguments: { changed: true } },
      wait: { attemptId, name: 'ruling', payload: { question: 'Proceed?' } },
      record: { attemptId, outputs: ['park-event'] },
    }
    const original = await snapshot()
    for (const bare of [
      { wait: { ...input.wait, payload: 'Proceed?' } },
      { record: { attemptId, outputs: 'park-event' } },
      { pin: { ...pin, stepPlan: 'bare' } },
      {
        close: {
          attemptId,
          status: 'done' as const,
          outputs: 'bare',
          endedAt: first.attempt!.updatedAt,
        },
      },
      { resume: { attemptId, outputs: 'bare' } },
    ])
      await expect(move(bare)).rejects.toMatchObject({ kind: 'refused' })
    expect(await snapshot()).toEqual(original)
    const restore = fault('lifecycle_stage_attempt', 'UPDATE')
    try {
      await expect(move(input)).rejects.toThrow(/forced lifecycle move failure|request failed/i)
    } finally {
      restore()
    }
    expect(await snapshot()).toEqual(original)
    const parked = await move(input)
    expect(parked.attempt?.outputs).toEqual(['park-event'])
    expect(parked.attempt?.status).toBe('waiting')
    expect(await move(input)).toEqual(parked)
    const repeated = await snapshot()
    const record = { attemptId, outputs: ['park-event', 'answer-event'] }
    await expect(move({ expect: expectPosition, record })).rejects.toMatchObject({
      code: 'lifecycle_step_stale',
    })
    expect(await snapshot()).toEqual(repeated)
    const resumed = await move({
      expect: { attemptId, updatedAt: parked.attempt!.updatedAt },
      record,
      resume: { attemptId, outputs: ['park-event'] },
    })
    expect(resumed.attempt?.outputs).toEqual(record.outputs)
    expect(resumed.attempt?.status).toBe('running')
  })
}

function replacedQuestion(setup: Setup) {
  test('a waiting question changes only under its own name and a current expectation', async () => {
    const { pin, move, snapshot } = await setup()
    const first = await move({ pin, open: step('first-step') })
    const attemptId = first.attempt!.id
    const wait = { attemptId, name: 'ruling', payload: { question: 'First?' } }
    const parked = await move({ wait })
    const current = { attemptId, updatedAt: parked.attempt!.updatedAt }
    const reworded = { ...wait, payload: { question: 'Second?' } }
    const before = await snapshot()
    for (const refused of [
      { wait: reworded },
      { expect: current, wait: { ...reworded, name: 'other' } },
    ])
      await expect(move(refused)).rejects.toMatchObject({ code: 'lifecycle_step_stale' })
    const close = { attemptId, status: 'done' as const, outputs: [], endedAt: at }
    await expect(
      move({ close, resume: { attemptId, outputs: [] }, record: { attemptId, outputs: ['x'] } }),
    ).rejects.toMatchObject({ kind: 'refused' })
    expect(await snapshot()).toEqual(before)
    const replaced = await move({ expect: current, wait: reworded })
    expect(replaced.attempt?.waitPayload).toEqual(reworded.payload)
    const noted = await move({ texts: { add: [{ ...text(newRecordId()), target: attemptId }] } })
    expect(noted.attempt!.updatedAt > replaced.attempt!.updatedAt).toBe(true)
  })
}

async function roundSetup(setup: Setup) {
  const fixture = await setup()
  await fixture.assign()
  const started = await fixture.move({
    pin: {
      ...fixture.pin,
      arguments: { branch: 'merged', worktree: '/fixture/merged', keep: 'yes' },
    },
    open: { ...step('update'), stage: 'update' },
  })
  const attempt = started.attempt!
  const body: LifecycleFlowMove = {
    ...holder,
    expect: { attemptId: attempt.id, updatedAt: attempt.updatedAt },
    close: { attemptId: attempt.id, status: 'failed', outputs: [], endedAt: at },
    open: { ...step('implement'), stage: 'implement', outputs: ['carried trail'] },
    round: { id: newRecordId() },
  }
  const land = () =>
    fixture.store.writeLifecycleAttempt(
      fixture.flow.id,
      { ...holder, stage: 'land', attempt: 1, status: 'done' },
      destination,
    )
  return { ...fixture, body, land }
}

function roundTransitions(setup: Setup, fault: Fault) {
  test('round move requires recorded landing and absent resources', async () => {
    const { store, flow, move, body, land, snapshot } = await roundSetup(setup)
    const before = await snapshot()
    await expect(move(body)).rejects.toThrow('workflow next')
    expect(await snapshot()).toEqual(before)
    await land()
    await store.writeLifecycleResourceIntent(
      flow.id,
      {
        ...holder,
        machine,
        kind: 'tree',
        branch: 'merged-branch',
        desired: 'present',
        observed: 'present',
      },
      destination,
    )
    const held = await snapshot()
    await expect(move(body)).rejects.toThrow('tree ship-cleanup merged-branch')
    expect(await snapshot()).toEqual(held)
  })

  test('round move rolls back both halves and repeats the successful result', async () => {
    const { store, flow, move, body, land, snapshot } = await roundSetup(setup)
    await land()
    const before = await snapshot()
    const restore = fault('lifecycle_change', 'INSERT')
    try {
      await expect(move(body)).rejects.toThrow()
    } finally {
      restore()
    }
    expect(await snapshot()).toEqual(before)

    const moved = await move(body)
    expect(moved.change).toMatchObject({ number: flow.number, id: body.round!.id, epoch: 1 })
    expect(moved.attempt).toMatchObject({ outputs: ['carried trail'] })
    expect(moved.change.arguments).toEqual({ keep: 'yes' })
    expect(await move(body)).toEqual(moved)
    expect(await store.getLifecycleChange(flow.id, destination)).toMatchObject({ outcome: 'done' })
  })

  test('two sessions attempting a round leave one successor', async () => {
    const { store, flow, move, body, land } = await roundSetup(setup)
    await land()
    const results = await Promise.allSettled([
      move(body),
      store.moveLifecycleFlow(
        flow.id,
        { ...body, session: 'other-session', round: { id: newRecordId() } },
        destination,
      ),
    ])
    expect(results.map(({ status }) => status)).toEqual(['fulfilled', 'rejected'])
    const { items } = await store.listLifecycleChanges(
      { projectId: flow.projectId, number: flow.number! },
      destination,
    )
    expect(items).toHaveLength(2)
  })
}
