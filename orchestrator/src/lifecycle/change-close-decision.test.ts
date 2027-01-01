import { expect, test } from 'bun:test'
import type {
  LifecycleAttemptRecord,
  LifecycleResourceRecord,
} from '../../../shared/lifecycle-contract.ts'
import type { LifecycleStage, LifecycleStageStatus } from '../../../shared/lifecycle-stages.ts'
import { type ChangeCloseFacts, decideChangeClose } from './change-close-decision.ts'

const at = '2026-12-29T00:00:00.000Z'
const liveUntil = '2026-12-29T00:01:00.000Z'
const ready: ChangeCloseFacts = {
  change: {
    id: 'change',
    projectId: 'project',
    taskKey: 'DEV-38',
    attempt: 1,
    mode: 'default',
    outcome: null,
    number: null,
    workflowVersionId: null,
    kind: null,
    currentAt: null,
    currentStage: null,
    epoch: 1,
    ownerSession: null,
    ownerMachine: null,
    leaseUntil: null,
    createdAt: at,
    updatedAt: at,
  },
  attempts: new Map(),
  flowAttempts: [],
  resources: [],
  liveRuns: [],
  openCursors: [],
  machine: 'local',
  session: 'caller',
  now: Date.parse(at),
  branch: null,
  disposed: false,
  taskCategory: 'done',
}
const tree: LifecycleResourceRecord = {
  id: 'tree',
  changeId: 'change',
  parentId: null,
  name: null,
  machine: 'local',
  kind: 'tree',
  path: '/trees/work',
  branch: 'work',
  desired: 'released',
  observed: 'absent',
  observedAt: at,
  epoch: 1,
  undo: null,
  createdAt: at,
  updatedAt: at,
}

test.each([
  ['closed change', { change: { ...ready.change, outcome: 'done' } }, 'already closed as done'],
  ['present tree', { resources: [{ ...tree, observed: 'present' }] }, '/trees/work'],
  [
    'resource identified by its branch',
    { resources: [{ ...tree, path: null, observed: 'present' }] },
    'tree work has no confirmed absence',
  ],
  ['unobserved tree', { resources: [{ ...tree, observedAt: null }] }, '/trees/work'],
  [
    'live run with own lease',
    {
      liveRuns: ['#42'],
      change: { ...ready.change, ownerSession: ready.session, leaseUntil: liveUntil },
    },
    '#42',
  ],
  ['open cursor', { openCursors: ['project:19'] }, 'open cursor project:19'],
  [
    'foreign lease',
    { change: { ...ready.change, ownerSession: 'other', leaseUntil: liveUntil } },
    'session other',
  ],
  ['foreign tree', { resources: [{ ...tree, machine: 'remote' }] }, 'machine remote'],
  ['remaining branch', { branch: { name: 'work', state: 'present' } }, 'branch work still exists'],
  [
    'unreadable branch',
    { branch: { name: 'work', state: 'unreadable' } },
    'branch work could not be read',
  ],
  ['no finish evidence', { taskCategory: 'active' }, 'no finish evidence'],
  ['unreadable task', { taskCategory: 'unreadable' }, 'task status is unreadable'],
] satisfies [string, Partial<ChangeCloseFacts>, string][])(
  'keeps a %s',
  (_label, facts, reason) => {
    expect(decideChangeClose({ ...ready, ...facts })).toEqual({
      kind: 'keep',
      reason: expect.stringContaining(reason),
    })
  },
)

function attempts(...entries: [LifecycleStage, LifecycleStageStatus][]) {
  return new Map(
    entries.map(([stage, status]) => [stage, { stage, status } as LifecycleAttemptRecord]),
  )
}

test('a finished close stage wins over landed work, an unfinished release and abandonment', () => {
  expect(
    decideChangeClose({
      ...ready,
      resources: [tree],
      taskCategory: 'dropped',
      disposed: true,
      attempts: attempts(['close', 'done'], ['land', 'done'], ['release', 'failed']),
    }),
  ).toEqual({ kind: 'close', outcome: 'done', reason: 'close stage is done' })
})

test.each([
  ['done', false, 'done', 'task is done'],
  ['done', true, 'abandoned', 'branch disposal is recorded'],
  ['dropped', true, 'abandoned', 'branch disposal is recorded'],
  ['dropped', false, 'abandoned', 'task was dropped'],
] as const)(
  'closes a %s task with disposal %s as %s',
  (taskCategory, disposed, outcome, reason) => {
    expect(decideChangeClose({ ...ready, taskCategory, disposed })).toEqual({
      kind: 'close',
      outcome,
      reason,
    })
  },
)

test('landed work closes an active task despite a waiting clean stage', () => {
  expect(
    decideChangeClose({
      ...ready,
      attempts: attempts(['land', 'done'], ['clean', 'waiting']),
      taskCategory: 'active',
    }),
  ).toEqual({ kind: 'close', outcome: 'done', reason: 'work has landed' })
})

test('landed work wins over disposal when later stages are done', () => {
  expect(
    decideChangeClose({
      ...ready,
      attempts: attempts(['land', 'done'], ['release', 'done'], ['update', 'done']),
      disposed: true,
    }),
  ).toEqual({ kind: 'close', outcome: 'done', reason: 'work has landed' })
})

test.each([
  ['release', 'failed'],
  ['update', 'running'],
  ['close', 'waiting'],
] as const)(
  'keeps landed work with a %s stage that is %s even with disposal evidence',
  (stage, status) => {
    expect(
      decideChangeClose({
        ...ready,
        attempts: attempts(['land', 'done'], [stage, status]),
        disposed: true,
      }),
    ).toEqual({ kind: 'keep', reason: `${stage} stage is ${status}` })
  },
)

test('a lease expiring at the decision time is no longer live', () => {
  expect(
    decideChangeClose({
      ...ready,
      change: { ...ready.change, ownerSession: 'other', leaseUntil: at },
    }),
  ).toEqual({ kind: 'close', outcome: 'done', reason: 'task is done' })
})

test('a pinned keyed flow can close based on its finished workflow step', () => {
  const facts: ChangeCloseFacts = {
    ...ready,
    change: { ...ready.change, number: 7, workflowVersionId: 'workflow' },
    taskCategory: 'active',
  }
  const provision = {
    stage: 'provision',
    step: null,
    status: 'done',
    endedAt: at,
  } as LifecycleAttemptRecord
  expect(decideChangeClose({ ...facts, flowAttempts: [provision] })).toEqual({
    kind: 'keep',
    reason: 'no finish evidence',
  })
  const finished = {
    stage: 'explore',
    step: 'explore',
    status: 'done',
    endedAt: at,
  } as LifecycleAttemptRecord
  expect(decideChangeClose({ ...facts, flowAttempts: [provision, finished] })).toEqual({
    kind: 'close',
    outcome: 'done',
    reason: 'last step is done',
  })
  expect(
    decideChangeClose({
      ...facts,
      flowAttempts: [finished],
      attempts: attempts(['land', 'done'], ['release', 'failed']),
    }),
  ).toEqual({ kind: 'keep', reason: 'release stage is failed' })
})

test('a sweep keeps a landed flow open while its cleanup step is active', () => {
  expect(
    decideChangeClose({
      ...ready,
      change: { ...ready.change, number: 7, workflowVersionId: 'workflow' },
      taskCategory: 'active',
      attempts: attempts(['land', 'done']),
      flowAttempts: [
        {
          stage: 'clean',
          step: 'finish-ship-cleanup',
          status: 'running',
        } as LifecycleAttemptRecord,
      ],
    }),
  ).toEqual({ kind: 'keep', reason: 'a step is running' })
})
