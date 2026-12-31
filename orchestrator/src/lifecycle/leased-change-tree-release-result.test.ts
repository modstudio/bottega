import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { LifecycleChangeRecord } from '../../../shared/lifecycle-contract.ts'
import { leasedChangeTreeReleaseResult } from './leased-change-tree-release-result.ts'

test('a live-lease keep names the owning session, machine, and expiry', () => {
  const change = {
    id: 'change',
    taskKey: 'DEV-3004',
    ownerSession: 'session-7',
    ownerMachine: 'machine-3',
    leaseUntil: '2026-12-25T15:00:00.000Z',
  } as LifecycleChangeRecord
  expect(leasedChangeTreeReleaseResult(change)).toMatchObject({
    outcomes: { keep: 1 },
    reports: [
      {
        kind: 'keep',
        reason: 'leased by session-7 on machine-3 until 2026-12-25T15:00:00.000Z',
        remedy: `${PLATFORM_SLUG} change reconcile DEV-3004`,
      },
    ],
  })
})

test('a live-lease keep without a recorded owner still says another session holds it', () => {
  const change = { id: 'change', taskKey: 'DEV-3004', leaseUntil: null } as LifecycleChangeRecord
  expect(leasedChangeTreeReleaseResult(change).reports[0]?.reason).toBe('leased by another session')
})

test('a taskless flow release report names the flow and reconciles by id', () => {
  const change = {
    id: 'flow-id',
    taskKey: null,
    number: 7,
    leaseUntil: null,
  } as LifecycleChangeRecord
  expect(leasedChangeTreeReleaseResult(change).reports[0]).toMatchObject({
    changeKey: 'flow 7',
    remedy: `${PLATFORM_SLUG} change reconcile flow-id`,
  })
})
