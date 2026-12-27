import { describe, expect, test } from 'bun:test'
import { changeLeaseHeld, resourcesReconciled } from './workflow-stage-exit-ports.ts'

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
