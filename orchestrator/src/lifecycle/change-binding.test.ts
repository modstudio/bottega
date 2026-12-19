import { describe, expect, test } from 'bun:test'
import type { LifecycleChangeRecord } from '../../../shared/lifecycle-contract.ts'
import { selectChangeBinding } from './change-binding.ts'

const change = (attempt: number): LifecycleChangeRecord => ({
  id: `change-${attempt}`,
  projectId: 'project',
  taskKey: 'DEV-2928',
  attempt,
  mode: 'default',
  currentStage: null,
  outcome: null,
  ownerSession: null,
  ownerMachine: null,
  leaseUntil: null,
  epoch: attempt,
  createdAt: '2026-12-19T00:00:00.000Z',
  updatedAt: '2026-12-19T00:00:00.000Z',
})

const branch = (candidate: LifecycleChangeRecord) => `DEV-2928-orch-${candidate.id}`

describe('selectChangeBinding', () => {
  test('fresh work reuses the highest open attempt whose branch is absent', () => {
    expect(
      selectChangeBinding([change(1), change(2)], branch, { kind: 'fresh' }, () => false),
    ).toEqual({
      change: change(2),
      branchOverride: null,
    })
  })

  test('fresh work opens a new attempt when every open change already has a branch', () => {
    expect(
      selectChangeBinding([change(1), change(2)], branch, { kind: 'fresh' }, () => true),
    ).toEqual({
      change: null,
      branchOverride: null,
    })
  })

  test('existing work reuses its matching attempt even when it is not latest', () => {
    expect(
      selectChangeBinding(
        [change(1), change(2)],
        branch,
        { kind: 'existing', branch: branch(change(1)) },
        () => true,
      ),
    ).toEqual({ change: change(1), branchOverride: null })
  })

  test('existing work opens a new attempt with its named branch when none derives it', () => {
    expect(
      selectChangeBinding(
        [change(1), change(2)],
        branch,
        { kind: 'existing', branch: 'legacy-run-branch' },
        () => true,
      ),
    ).toEqual({ change: null, branchOverride: 'legacy-run-branch' })
  })
})
