import { describe, expect, test } from 'bun:test'
import {
  type KeyedLifecycleChangeRecord,
  type LifecycleChangeRecord,
  numberedFlowBranch,
} from '../../../shared/lifecycle-contract.ts'
import { boundTreeIdentity, selectChangeBinding } from './change-binding.ts'

const change = (attempt: number): KeyedLifecycleChangeRecord => ({
  id: `change-${attempt}`,
  projectId: 'project',
  taskKey: 'DEV-2928',
  attempt,
  mode: 'default',
  number: null,
  kind: null,
  currentAt: null,
  currentStage: null,
  outcome: null,
  ownerSession: null,
  ownerMachine: null,
  leaseUntil: null,
  epoch: attempt,
  createdAt: '2026-12-19T00:00:00.000Z',
  updatedAt: '2026-12-19T00:00:00.000Z',
})

const project = { path: '/project', branchTemplate: 'DEV-2928-orch-{id}' }
const branch = (candidate: LifecycleChangeRecord) => `DEV-2928-orch-${candidate.id}`
const noRecordedBranches = new Map<string, string | null>()

describe('selectChangeBinding', () => {
  test('fresh work reuses the highest open attempt whose branch is absent', () => {
    expect(
      selectChangeBinding(
        [change(1), change(2)],
        project,
        noRecordedBranches,
        { kind: 'fresh' },
        () => false,
      ),
    ).toEqual({
      change: change(2),
      branch: branch(change(2)),
    })
  })

  test('fresh work opens a new attempt when every open change already has a branch', () => {
    expect(
      selectChangeBinding(
        [change(1), change(2)],
        project,
        noRecordedBranches,
        { kind: 'fresh' },
        () => true,
      ),
    ).toEqual({
      change: null,
      branch: null,
    })
  })

  test('existing work reuses its matching attempt even when it is not latest', () => {
    expect(
      selectChangeBinding(
        [change(1), change(2)],
        project,
        noRecordedBranches,
        { kind: 'existing', branch: branch(change(1)) },
        () => true,
      ),
    ).toEqual({ change: change(1), branch: branch(change(1)) })
  })

  test('existing work opens a new attempt with its named branch when none derives it', () => {
    expect(
      selectChangeBinding(
        [change(1), change(2)],
        project,
        noRecordedBranches,
        { kind: 'existing', branch: 'legacy-run-branch' },
        () => true,
      ),
    ).toEqual({ change: null, branch: 'legacy-run-branch' })
  })

  test('existing work matches a recorded branch instead of the derived branch', () => {
    const recorded = new Map([[change(1).id, 'legacy-run-branch']])
    expect(
      selectChangeBinding(
        [change(1)],
        project,
        recorded,
        { kind: 'existing', branch: 'legacy-run-branch' },
        () => true,
      ),
    ).toEqual({ change: change(1), branch: 'legacy-run-branch' })
    expect(boundTreeIdentity(change(1), project, 'legacy-run-branch').branch).toBe(
      'legacy-run-branch',
    )
  })

  test.each([
    ['matches the task branch during an interrupted rename', 'DEV-2928'],
    ['does not match the task branch for a flow without a task', null],
  ] as const)('%s', (_title, taskKey) => {
    const flow = { ...change(1), number: 7, taskKey }
    const flowBranch = numberedFlowBranch(flow.number, flow.id)
    const taskBranch = branch(flow)
    expect(
      selectChangeBinding(
        [flow],
        project,
        new Map([[flow.id, flowBranch]]),
        { kind: 'existing', branch: taskBranch },
        () => true,
      ),
    ).toEqual(taskKey ? { change: flow, branch: flowBranch } : { change: null, branch: taskBranch })
  })

  test('fresh work tests the recorded branch ref instead of the derived branch ref', () => {
    const recorded = new Map([[change(1).id, 'legacy-run-branch']])
    expect(
      selectChangeBinding(
        [change(1)],
        project,
        recorded,
        { kind: 'fresh' },
        (candidate) => candidate === 'legacy-run-branch',
      ),
    ).toEqual({ change: null, branch: null })
  })
})
