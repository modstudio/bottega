import { expect, test } from 'bun:test'
import { newRecordId } from '../../../shared/record-id.ts'
import type { RecordLifecycleClient } from './record-api-client-lifecycle.ts'
import type {
  LifecycleConversion,
  LifecycleConversionResult,
} from './record-lifecycle-conversion-input.ts'

type Pin = NonNullable<LifecycleConversion['pin']>
type Seed = (input: LifecycleConversion, number: number, pin: Pin, withQuestion?: boolean) => void
const destination = { destinationSpaceId: '' }
const note = {
  n: 1,
  slug: 'research',
  note: 'Research recorded.',
  at: '2026-12-25T12:00:00.000Z',
  evidence: [{ flag: 'artifact', value: 'test-proof' }],
}

export function lifecycleConversionContract(
  client: () => RecordLifecycleClient,
  project: () => string,
  pinIds: () => Pick<Pin, 'workflowVersionId' | 'catalogueVersionId'>,
  seed: Seed,
  fault: (table: string, verb: 'INSERT' | 'UPDATE') => () => void,
) {
  let number = 42_000
  const plan = (
    kind: LifecycleConversion['kind'] = 'feature',
    withQuestion = false,
    deferSeed = false,
  ) => {
    const cursorId = newRecordId()
    const taskKey = `DEV-CONVERT-${cursorId}`
    const input: LifecycleConversion = {
      projectId: project(),
      cursorId,
      taskKey,
      cursorTaskKey: taskKey,
      workflow: 'plan-task',
      revision: 1,
      state: 'active',
      kind,
      localRun: false,
      apply: false,
      pin: { ...pinIds(), arguments: { key: taskKey }, stage: 'open', stepPlan: {}, trail: [note] },
    }
    const cursor = number++
    const seedPlan = () => seed(input, cursor, input.pin!, withQuestion)
    if (!deferSeed) seedPlan()
    const record = client()
    return {
      input,
      cursor,
      seedPlan,
      record,
      convert: (changes: Partial<LifecycleConversion> = {}) =>
        record.convertLifecyclePlan({ ...input, ...changes }, destination),
      changes: () =>
        record.listLifecycleChanges({ projectId: project(), number: cursor }, destination),
    }
  }

  test.each(['feature', 'epic'] as const)(
    'conversion lists and opens a %s at the same number once',
    async (kind) => {
      const fixture = plan(kind)
      expect(await fixture.convert()).toEqual({ action: 'convert', kind })
      expect((await fixture.changes()).items).toEqual([])
      expect(await fixture.convert({ localRun: true, apply: true })).toEqual({
        action: 'skip',
        reason: 'live run',
      })
      expect(await fixture.convert({ revision: 0, apply: true })).toMatchObject({
        action: 'failed',
      })
      expect(await fixture.convert({ apply: true })).toEqual({ action: 'convert', kind })
      const {
        items: [change],
      } = await fixture.changes()
      expect(change).toMatchObject({
        number: fixture.cursor,
        taskKey: fixture.input.taskKey,
        kind,
        mode: kind,
        ownerSession: 'conversion-owner',
        leaseUntil: '1970-01-01T00:00:00.000Z',
      })
      expect(
        await fixture.record.listLifecycleAttempts({ changeId: change!.id }, destination),
      ).toMatchObject({
        items: [{ step: 'start', status: 'running', outputs: [note] }],
      })
      expect(await fixture.convert({ apply: true })).toMatchObject({ action: 'failed' })
      expect((await fixture.changes()).items).toHaveLength(1)
    },
  )

  planStateCases(plan)
  pinValidationCases(plan)
  numberedFlowCase(plan)
  existingChangeCases(plan, fault)
}

function planStateCases(
  plan: (kind?: LifecycleConversion['kind'], withQuestion?: boolean) => ConversionFixture,
) {
  test.each(['done', 'dropped'])('conversion abandons a plan whose task is %s', async (state) => {
    const fixture = plan()
    expect(await fixture.convert({ state })).toEqual({
      action: 'abandon',
      reason: `task is ${state}`,
    })
    expect(await fixture.convert({ state, apply: true })).toMatchObject({ action: 'abandon' })
    expect((await fixture.changes()).items).toEqual([])
    expect(await fixture.convert()).toMatchObject({ action: 'failed' })
  })

  test('conversion skips a plan with an open question', async () => {
    const fixture = plan('feature', true)
    expect(await fixture.convert()).toEqual({ action: 'skip', reason: 'open question' })
    expect(await fixture.convert({ state: 'done', apply: true })).toEqual({
      action: 'skip',
      reason: 'open question',
    })
    expect((await fixture.changes()).items).toEqual([])
  })

  test('conversion skips a dropped task with a live run', async () => {
    const fixture = plan()
    expect(await fixture.convert({ state: 'dropped', localRun: true, apply: true })).toEqual({
      action: 'skip',
      reason: 'live run',
    })
    expect(await fixture.convert()).toMatchObject({ action: 'convert' })
  })
}

function pinValidationCases(plan: () => ConversionFixture) {
  test.each(['workflowVersionId', 'catalogueVersionId'] as const)(
    'conversion refuses an unavailable %s without closing the plan',
    async (field) => {
      const fixture = plan()
      const pin = { ...fixture.input.pin!, [field]: newRecordId() }
      expect(await fixture.convert({ pin, apply: true })).toMatchObject({ action: 'failed' })
      expect((await fixture.changes()).items).toEqual([])
      expect(await fixture.convert()).toMatchObject({ action: 'convert' })
    },
  )

  test.each([
    ['stepPlan', { start: 'sometimes' }],
    ['trail', [{ ...note, evidence: [{}] }]],
  ] as const)('conversion rejects malformed %s at its boundary', async (field, value) => {
    const fixture = plan()
    const pin = { ...fixture.input.pin!, [field]: value } as Pin
    await expect(fixture.convert({ pin, apply: true })).rejects.toThrow()
    expect((await fixture.changes()).items).toEqual([])
    expect(await fixture.convert()).toMatchObject({ action: 'convert' })
  })
}

function numberedFlowCase(
  plan: (
    kind?: LifecycleConversion['kind'],
    withQuestion?: boolean,
    deferSeed?: boolean,
  ) => ConversionFixture & { seedPlan(): void },
) {
  test('conversion skips a task that already has an open numbered flow', async () => {
    const fixture = plan('feature', false, true)
    const session = 'conversion-owner'
    const opened = await fixture.record.openLifecycleFlow(
      {
        projectId: fixture.input.projectId,
        session,
        machine: 'conversion-machine',
      },
      destination,
    )
    await fixture.record.assignLifecycleFlow(
      {
        id: opened.id,
        epoch: opened.epoch,
        session,
        taskKey: fixture.input.taskKey.toLowerCase(),
        kind: 'feature',
      },
      destination,
    )
    fixture.seedPlan()
    expect(await fixture.convert()).toEqual({
      action: 'skip',
      reason: `task already has open flow ${opened.number}`,
    })
    expect(await fixture.convert({ apply: true })).toEqual({
      action: 'skip',
      reason: `task already has open flow ${opened.number}`,
    })
    expect((await fixture.changes()).items).toEqual([])
  })
}

type ConversionFixture = {
  input: LifecycleConversion
  cursor: number
  record: RecordLifecycleClient
  convert(changes?: Partial<LifecycleConversion>): Promise<LifecycleConversionResult>
  changes(): ReturnType<RecordLifecycleClient['listLifecycleChanges']>
}

function existingChangeCases(
  plan: (kind?: LifecycleConversion['kind']) => ConversionFixture,
  fault: (table: string, verb: 'INSERT' | 'UPDATE') => () => void,
) {
  test.each([null, 'plan', 'provision', 'review'] as const)(
    'conversion checks an existing unnumbered change at stage %s',
    async (stage) => {
      const fixture = plan()
      const { projectId, taskKey } = fixture.input
      const change = await fixture.record.openLifecycleChange(
        { projectId, taskKey: taskKey.toLowerCase(), mode: 'default' },
        destination,
      )
      const holder = { session: 'conversion-owner', machine: 'conversion-machine', ttlSeconds: 30 }
      const lease = await fixture.record.takeLifecycleLease(change.id, holder, destination)
      if (stage)
        await fixture.record.writeLifecycleAttempt(
          change.id,
          {
            ...holder,
            epoch: lease.epoch,
            stage,
            attempt: 1,
            status: 'done',
          },
          destination,
        )
      const result = await fixture.convert({ apply: true })
      if (stage === 'review') {
        expect(result).toEqual({ action: 'skip', reason: 'change is at review' })
        expect((await fixture.changes()).items).toEqual([])
        return
      }
      expect(result).toMatchObject({ action: 'convert' })
      expect((await fixture.changes()).items).toMatchObject([
        {
          id: change.id,
          attempt: change.attempt,
          currentStage: stage ?? 'open',
          taskKey,
          leaseUntil: lease.leaseUntil,
          ownerMachine: holder.machine,
        },
      ])
      expect(
        (await fixture.record.listLifecycleAttempts({ changeId: change.id }, destination)).items,
      ).toEqual(
        expect.arrayContaining([
          ...(stage ? [expect.objectContaining({ step: null, stage, status: 'done' })] : []),
          expect.objectContaining({ step: 'start', stage: 'open', status: 'running' }),
        ]),
      )
    },
  )

  test('conversion respects a live lease taken by another session after listing', async () => {
    const fixture = plan()
    const { projectId, taskKey } = fixture.input
    const change = await fixture.record.openLifecycleChange(
      { projectId, taskKey, mode: 'default' },
      destination,
    )
    expect(await fixture.convert()).toMatchObject({ action: 'convert' })
    await fixture.record.takeLifecycleLease(
      change.id,
      {
        session: 'other-owner',
        machine: 'other-machine',
        ttlSeconds: 30,
      },
      destination,
    )
    expect(await fixture.convert({ apply: true })).toEqual({
      action: 'skip',
      reason: 'change has a live lease held by session other-owner',
    })
    expect((await fixture.changes()).items).toEqual([])
  })

  test('a write failure rolls back one plan without blocking another conversion', async () => {
    const first = plan()
    const second = plan()
    const restore = fault('lifecycle_stage_attempt', 'INSERT')
    try {
      await expect(first.convert({ apply: true })).rejects.toThrow('forced lifecycle move failure')
    } finally {
      restore()
    }
    expect((await first.changes()).items).toEqual([])
    expect(await second.convert({ apply: true })).toMatchObject({ action: 'convert' })
    expect(await first.convert({ apply: true })).toMatchObject({ action: 'convert' })
  })
}
