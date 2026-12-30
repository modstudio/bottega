import { describe, expect, test } from 'bun:test'
import type {
  LifecycleAttemptRecord,
  LifecycleChangeRecord,
} from '../../../shared/lifecycle-contract.ts'
import type { LifecycleStage } from '../../../shared/lifecycle-stages.ts'
import { type LifecycleFacts, nextLifecycleAction } from './lifecycle-next.ts'

const change = (leaseUntil: string | null = null): LifecycleChangeRecord & { taskKey: string } => ({
  id: crypto.randomUUID(),
  projectId: crypto.randomUUID(),
  taskKey: 'DEV-2906',
  attempt: 1,
  mode: 'default',
  number: null,
  kind: null,
  currentAt: null,
  currentStage: null,
  outcome: null,
  ownerSession: null,
  ownerMachine: null,
  leaseUntil,
  epoch: 0,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
})
const attempt = (
  stage: LifecycleStage,
  status: LifecycleAttemptRecord['status'],
  values: Partial<LifecycleAttemptRecord> = {},
): LifecycleAttemptRecord => ({
  id: crypto.randomUUID(),
  changeId: 'change',
  stage,
  attempt: 1,
  status,
  epoch: 1,
  outputs: [],
  error: null,
  remedy: null,
  idempotencyKey: null,
  waitName: null,
  waitPayload: null,
  startedAt: null,
  endedAt: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...values,
})
const facts = (values: Partial<LifecycleFacts> = {}): LifecycleFacts => ({
  now: '2026-01-02T00:00:00.000Z',
  skipped: [],
  answeredWaits: [],
  rulings: [],
  ...values,
})
const completedBefore = (stage: LifecycleStage) => {
  const stages: LifecycleStage[] = [
    'open',
    'plan',
    'provision',
    'implement',
    'review',
    'gate',
    'pull request',
    'land',
    'release',
    'update',
    'clean',
    'close',
  ]
  return stages.slice(0, stages.indexOf(stage)).map((prior) => attempt(prior, 'done'))
}

describe('nextLifecycleAction', () => {
  test('starts the first unfinished stage and honors skips', () => {
    expect(nextLifecycleAction(change(), [], facts())).toEqual({ action: 'start', stage: 'open' })
    expect(nextLifecycleAction(change(), [], facts({ skipped: ['open'] }))).toEqual({
      action: 'start',
      stage: 'plan',
    })
  })

  test('retries an expired running stage and waits on a live lease', () => {
    const attempts = [attempt('open', 'running')]
    expect(nextLifecycleAction(change('2026-01-01T00:00:00.000Z'), attempts, facts())).toEqual({
      action: 'retry',
      stage: 'open',
    })
    expect(nextLifecycleAction(change('2026-01-03T00:00:00.000Z'), attempts, facts())).toEqual({
      action: 'wait',
      name: 'lease:open',
    })
  })

  test('waits on an unanswered named wait and resumes an answered one', () => {
    const attempts = [attempt('open', 'waiting', { waitName: 'q1' })]
    expect(nextLifecycleAction(change(), attempts, facts())).toEqual({ action: 'wait', name: 'q1' })
    expect(nextLifecycleAction(change(), attempts, facts({ answeredWaits: ['q1'] }))).toEqual({
      action: 'resume',
      stage: 'open',
    })
  })

  test('requests a pre-land ruling, retries, or compensates done stages in reverse', () => {
    const attempts = [
      attempt('open', 'done'),
      attempt('plan', 'done'),
      attempt('provision', 'failed', { attempt: 2 }),
    ]
    expect(nextLifecycleAction(change(), attempts, facts())).toEqual({
      action: 'ruling',
      stage: 'provision',
      options: ['retry', 'compensate'],
    })
    expect(
      nextLifecycleAction(
        change(),
        attempts,
        facts({ rulings: [{ stage: 'provision', attempt: 2, choice: 'retry' }] }),
      ),
    ).toEqual({ action: 'retry', stage: 'provision' })
    expect(
      nextLifecycleAction(
        change(),
        attempts,
        facts({ rulings: [{ stage: 'provision', attempt: 2, choice: 'compensate' }] }),
      ),
    ).toEqual({ action: 'compensate', stages: ['plan', 'open'] })
  })

  test('continues partial compensation and finishes complete compensation', () => {
    const ruling = facts({
      rulings: [{ stage: 'provision', attempt: 1, choice: 'compensate' }],
    })
    expect(
      nextLifecycleAction(
        change(),
        [attempt('open', 'compensated'), attempt('plan', 'done'), attempt('provision', 'failed')],
        ruling,
      ),
    ).toEqual({ action: 'compensate', stages: ['plan'] })
    expect(
      nextLifecycleAction(
        change(),
        [
          attempt('open', 'compensated'),
          attempt('plan', 'compensated'),
          attempt('provision', 'failed'),
        ],
        ruling,
      ),
    ).toEqual({ action: 'finish' })
  })

  test('requests resume from land on and ignores choices outside the offered options', () => {
    const attempts = [...completedBefore('release'), attempt('release', 'failed')]
    expect(
      nextLifecycleAction(
        change(),
        attempts,
        facts({ rulings: [{ stage: 'release', attempt: 1, choice: 'compensate' }] }),
      ),
    ).toEqual({ action: 'ruling', stage: 'release', options: ['resume'] })
    expect(
      nextLifecycleAction(
        change(),
        attempts,
        facts({ rulings: [{ stage: 'release', attempt: 1, choice: 'resume' }] }),
      ),
    ).toEqual({ action: 'resume', stage: 'release' })
  })

  test('ignores a resume ruling before land and finishes completed stages', () => {
    const failed = [attempt('open', 'failed')]
    expect(
      nextLifecycleAction(
        change(),
        failed,
        facts({ rulings: [{ stage: 'open', attempt: 1, choice: 'resume' }] }),
      ),
    ).toEqual({ action: 'ruling', stage: 'open', options: ['retry', 'compensate'] })
    expect(
      nextLifecycleAction(
        change(),
        completedBefore('close').concat(attempt('close', 'done')),
        facts(),
      ),
    ).toEqual({
      action: 'finish',
    })
  })
})
