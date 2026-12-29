import { expect, test } from 'bun:test'
import type {
  LifecycleAttemptRecord,
  LifecycleResourceRecord,
} from '../../../shared/lifecycle-contract.ts'
import { type ChangeCloseFacts, decideChangeClose } from './change-close-decision.ts'

const at = '2026-12-29T00:00:00.000Z'
const ready: ChangeCloseFacts = {
  change: {
    id: 'change',
    projectId: 'project',
    taskKey: 'DEV-38',
    attempt: 1,
    mode: 'default',
    outcome: null,
    currentStage: null,
    epoch: 1,
    ownerSession: null,
    ownerMachine: null,
    leaseUntil: null,
    createdAt: at,
    updatedAt: at,
  },
  attempts: new Map(),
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
  ['unobserved tree', { resources: [{ ...tree, observedAt: null }] }, '/trees/work'],
  [
    'live run with own lease',
    {
      liveRuns: ['#42'],
      change: { ...ready.change, ownerSession: ready.session, leaseUntil: at },
    },
    '#42',
  ],
  ['open cursor', { openCursors: ['project:19'] }, 'open cursor project:19'],
  [
    'foreign lease',
    { change: { ...ready.change, ownerSession: 'other', leaseUntil: at } },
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

test('a finished close stage wins over both forms of abandonment', () => {
  const attempt = { stage: 'close', status: 'done' } as LifecycleAttemptRecord
  expect(
    decideChangeClose({
      ...ready,
      resources: [tree],
      taskCategory: 'dropped',
      disposed: true,
      attempts: new Map([['close', attempt]]),
    }),
  ).toEqual({ kind: 'close', outcome: 'done', reason: 'close stage is done' })
})

test.each([
  ['done', true, 'done', 'task is done'],
  ['active', true, 'abandoned', 'branch disposal is recorded'],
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
