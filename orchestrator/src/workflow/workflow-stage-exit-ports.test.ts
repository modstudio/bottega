import { describe, expect, test } from 'bun:test'
import { changeLeaseHeld, foreignChangeLeaseHeld } from './workflow-change-lease.ts'
import {
  closeExitMet,
  gateExitMet,
  implementExitMet,
  landExitMet,
  pullRequestExitMet,
  releaseExitMet,
  resourcesReconciled,
  reviewExitMet,
  updateExitMet,
} from './workflow-stage-exit-ports.ts'

describe('changeLeaseHeld', () => {
  const now = Date.parse('2026-12-25T12:00:00.000Z')

  test('requires this session to hold an unexpired lease', () => {
    expect(
      changeLeaseHeld(
        { ownerSession: 'owner', leaseUntil: '2026-12-25T12:01:00.000Z' },
        'owner',
        now,
      ),
    ).toBe(true)
    expect(
      changeLeaseHeld(
        { ownerSession: 'other', leaseUntil: '2026-12-25T12:01:00.000Z' },
        'owner',
        now,
      ),
    ).toBe(false)
    expect(
      changeLeaseHeld(
        { ownerSession: 'owner', leaseUntil: '2026-12-25T12:00:00.000Z' },
        'owner',
        now,
      ),
    ).toBe(false)
  })
})

describe('foreignChangeLeaseHeld', () => {
  const now = Date.parse('2026-12-27T03:00:00.000Z')

  test('is true only for another session with a future expiry', () => {
    expect(
      foreignChangeLeaseHeld(
        { ownerSession: 'holder', leaseUntil: '2026-12-27T04:00:00.000Z' },
        'caller',
        now,
      ),
    ).toBe(true)
    expect(
      foreignChangeLeaseHeld(
        { ownerSession: 'caller', leaseUntil: '2026-12-27T04:00:00.000Z' },
        'caller',
        now,
      ),
    ).toBe(false)
    expect(
      foreignChangeLeaseHeld(
        { ownerSession: 'holder', leaseUntil: '2026-12-27T02:00:00.000Z' },
        'caller',
        now,
      ),
    ).toBe(false)
    expect(foreignChangeLeaseHeld({ ownerSession: null, leaseUntil: null }, 'caller', now)).toBe(
      false,
    )
  })
})

describe('resourcesReconciled', () => {
  test('provision requires at least one intent and every resource present', () => {
    expect(resourcesReconciled('provision', [])).toBe(false)
    expect(resourcesReconciled('provision', [{ id: 'tree', observed: 'present' }])).toBe(true)
    expect(
      resourcesReconciled('provision', [
        { id: 'tree', observed: 'present' },
        { id: 'ports', observed: 'unknown' },
      ]),
    ).toBe(false)
  })

  test('clean permits only absent resources or resources with an uncleared claim', () => {
    const resources = [
      { id: 'tree', observed: 'absent' },
      { id: 'ports', observed: 'present' },
    ]
    expect(resourcesReconciled('clean', resources)).toBe(false)
    expect(
      resourcesReconciled('clean', resources, [{ resourceId: 'ports', clearedAt: null }]),
    ).toBe(true)
    expect(
      resourcesReconciled('clean', resources, [
        { resourceId: 'ports', clearedAt: '2026-12-25T12:00:00.000Z' },
      ]),
    ).toBe(false)
  })
})

describe('stage exit fact judgments', () => {
  test('implement requires bound terminal runs and no open question', () => {
    expect(implementExitMet([], new Set())).toBe(false)
    expect(implementExitMet([{ rootId: 'run-1', status: 'ok' }], new Set())).toBe(true)
    expect(implementExitMet([{ rootId: 'run-1', status: 'running' }], new Set())).toBe(false)
    expect(implementExitMet([{ rootId: 'run-1', status: 'ok' }], new Set(['run-1']))).toBe(false)
  })

  test('review requires a complete measured admission', () => {
    expect(reviewExitMet({ kind: 'measured', complete: true })).toBe(true)
    expect(reviewExitMet({ kind: 'measured', complete: false })).toBe(false)
    expect(reviewExitMet({ kind: 'unmeasured' })).toBe(false)
  })

  test('gate requires a passing gate number', () => {
    expect(gateExitMet(12)).toBe(true)
    expect(gateExitMet(null)).toBe(false)
  })

  test('pull request requires an open head pull request with a CI attempt', () => {
    expect(pullRequestExitMet('OPEN', true)).toBe(true)
    expect(pullRequestExitMet('OPEN', false)).toBe(false)
    expect(pullRequestExitMet('MERGED', true)).toBe(false)
  })

  test('land requires a landing commit on the configured landing branch', () => {
    expect(landExitMet('merge-sha', 'main', true)).toBe(true)
    expect(landExitMet(null, 'main', true)).toBe(false)
    expect(landExitMet('merge-sha', null, true)).toBe(false)
    expect(landExitMet('merge-sha', 'main', false)).toBe(false)
  })

  test('release requires proof for every required rung', () => {
    expect(releaseExitMet(['staging', 'production'], new Set(['staging', 'production']))).toBe(true)
    expect(releaseExitMet(['staging', 'production'], new Set(['staging']))).toBe(false)
  })

  test('update requires a landing commit contained by the registered checkout', () => {
    expect(updateExitMet('merge-sha', true)).toBe(true)
    expect(updateExitMet('merge-sha', false)).toBe(false)
    expect(updateExitMet(null, true)).toBe(false)
  })

  test('close requires the tracker done category', () => {
    expect(closeExitMet('done')).toBe(true)
    expect(closeExitMet('active')).toBe(false)
  })
})
