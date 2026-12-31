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
    const obligations = () => store.listLifecycleObligations({ changeId: flow.id }, destination)
    const texts = (after?: string) =>
      store.listLifecycleStepTexts({ changeId: flow.id, after }, destination)
    const snapshot = async () => ({
      position: await move({}),
      attempts: await store.listLifecycleAttempts({ changeId: flow.id }, destination),
      obligations: await obligations(),
      texts: await texts(),
    })
    return { pin, store, flow, move, obligations, texts, snapshot }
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
  rollback(setup, fault)
  fencing(setup, expire)
  copyOwnership(setup)
}

function transitions(setup: Setup) {
  test('moves a pinned flow through wait, answer, next step and abandonment', async () => {
    const { pin, move, store, flow, obligations, texts, snapshot } = await setup()
    const textId = newRecordId()
    const obligationId = newRecordId()
    const openObligationId = newRecordId()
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
      obligations: { add: [obligation(obligationId), obligation(openObligationId)] },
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
    const satisfied = {
      id: obligationId,
      satisfiedAt: at,
      satisfiedStepOrdinal: 1,
      satisfiedStepSlug: 'second-step',
      satisfiedEvidence: ['proof'],
    }
    const second = await move({
      close,
      open: step('second-step'),
      obligations: { satisfy: [satisfied] },
      texts: { remove: [textId] },
      copies: [textCopy],
    })
    expect(second.attempt!.step).toBe('second-step')
    expect((await obligations()).items).toMatchObject([
      { id: obligationId, stageAttemptId: attemptId, satisfiedEvidence: ['proof'] },
      { id: openObligationId, satisfiedAt: null, abandonedAt: null },
    ])
    expect((await texts()).items).toMatchObject([
      { id: textId, body: '', copy: { taskDocumentReference: textCopy.taskDocumentReference } },
    ])
    const before = await snapshot()
    expect(await move(first)).toEqual(second)
    expect(await move({ close })).toEqual(second)
    expect(await move({ obligations: { satisfy: [satisfied] } })).toEqual(second)
    const abandonment = { abandonedAt: at, abandonedReason: 'abandoned' }
    for (const obligations of [
      { satisfy: [{ ...satisfied, satisfiedEvidence: ['other'] }] },
      { abandon: [{ id: obligationId, ...abandonment }] },
    ])
      await expect(move({ obligations })).rejects.toMatchObject({ code: 'lifecycle_step_stale' })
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
      obligations: {
        abandon: [{ id: openObligationId, ...abandonment }],
      },
    })
    expect(abandoned.attempt).toBeNull()
    expect((await obligations()).items.map((item) => item.abandonedReason)).toEqual([
      null,
      'abandoned',
    ])
    expect(
      await store.closeLifecycleChange(flow.id, { ...holder, outcome: 'abandoned' }, destination),
    ).toEqual({ kind: 'ok' })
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
