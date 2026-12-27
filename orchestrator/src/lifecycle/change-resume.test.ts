import { describe, expect, test } from 'bun:test'
import type {
  LifecycleAttemptRecord,
  LifecycleChangeRecord,
} from '../../../shared/lifecycle-contract.ts'
import { LifecycleLeaseHeldError } from '../record/record-api-client-lifecycle.ts'
import { resumeChange } from './change-resume.ts'
import { nextLifecycleAction } from './lifecycle-next.ts'
import type { LifecycleService } from './lifecycle-service.ts'

const change = (leaseUntil: string | null = null): LifecycleChangeRecord => ({
  id: crypto.randomUUID(),
  projectId: crypto.randomUUID(),
  taskKey: 'DEV-3011',
  attempt: 1,
  mode: 'default',
  currentStage: 'plan',
  outcome: null,
  ownerSession: leaseUntil ? 'old-session' : null,
  ownerMachine: leaseUntil ? 'old-machine' : null,
  leaseUntil,
  epoch: 2,
  createdAt: new Date(0).toISOString(),
  updatedAt: new Date(0).toISOString(),
})

const attempt = (
  stage: LifecycleAttemptRecord['stage'],
  status: LifecycleAttemptRecord['status'],
) =>
  ({
    id: crypto.randomUUID(),
    changeId: '',
    projectId: '',
    stage,
    step: null,
    attempt: 1,
    status,
    outputs: null,
    error: null,
    remedy: null,
    idempotencyKey: null,
    waitName: null,
    waitPayload: null,
    startedAt: null,
    endedAt: null,
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
  }) as unknown as LifecycleAttemptRecord

function fixture(input: {
  change?: LifecycleChangeRecord
  attempts?: LifecycleAttemptRecord[]
  take?: () => Promise<{ epoch: number; leaseUntil: string }>
}) {
  const selected = input.change ?? change()
  const takes: string[] = []
  const service = {
    openForTask: async () => selected,
    takeLease: async () => {
      takes.push(selected.id)
      return input.take
        ? input.take()
        : { epoch: selected.epoch + 1, leaseUntil: '2026-12-27T04:00:00.000Z' }
    },
    attempts: async () => input.attempts ?? [],
    next: nextLifecycleAction,
  } as unknown as LifecycleService
  return { service, selected, takes }
}

const base = {
  projectId: crypto.randomUUID(),
  taskKey: 'DEV-3011',
  session: 'new-session',
  machine: 'machine',
  ttlSeconds: 900,
  now: '2026-12-27T03:00:00.000Z',
  destination: { destinationSpaceId: crypto.randomUUID() },
}

describe('resumeChange', () => {
  test('takes a free lease and rebinds the cursor to the caller', async () => {
    const value = fixture({})
    const rebound: string[] = []
    const result = await resumeChange({
      ...base,
      lifecycle: value.service,
      rebind: async (id) => {
        rebound.push(id)
        return { cursor: 17, step: 'design', lifecycleStage: 'open' }
      },
    })
    expect(value.takes).toEqual([value.selected.id])
    expect(rebound).toEqual([value.selected.id])
    expect(result).toMatchObject({ epoch: 3, cursor: { cursor: 17 } })
  })

  test('surfaces a held lease with the holder session and expiry', async () => {
    const value = fixture({
      take: async () => {
        throw new LifecycleLeaseHeldError('holder-session', '2026-12-27T04:00:00.000Z')
      },
    })
    await expect(
      resumeChange({ ...base, lifecycle: value.service, rebind: async () => null }),
    ).rejects.toMatchObject({
      ownerSession: 'holder-session',
      leaseUntil: '2026-12-27T04:00:00.000Z',
    })
  })

  test('takes an expired lease without asking', async () => {
    const expired = change('2026-12-27T02:00:00.000Z')
    const value = fixture({ change: expired })
    const result = await resumeChange({
      ...base,
      lifecycle: value.service,
      rebind: async () => null,
    })
    expect(result.epoch).toBe(expired.epoch + 1)
  })

  test('reports the first unfinished stage and a cursor mismatch without moving it', async () => {
    const value = fixture({
      attempts: [attempt('open', 'done'), attempt('plan', 'skipped')],
    })
    const result = await resumeChange({
      ...base,
      lifecycle: value.service,
      rebind: async () => ({ cursor: 17, step: 'design', lifecycleStage: 'plan' }),
    })
    expect(result.action).toEqual({ action: 'start', stage: 'provision' })
    expect(result.cursor).toEqual({ cursor: 17, step: 'design', lifecycleStage: 'plan' })
    expect(result.stageMismatch).toBe(true)
  })
})
