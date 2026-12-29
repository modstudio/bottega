import { expect, test } from 'bun:test'
import type { LifecycleChangeRecord } from '../../../shared/lifecycle-contract.ts'
import { recordedDisposal } from './workflow-change-close.ts'

const change = { createdAt: '2026-12-29T00:00:00.000Z' } as LifecycleChangeRecord
const disposal = {
  branch: 'work',
  reason: 'abandoned',
  disposed_at: '2026-12-29T01:00:00.000Z',
}

test('an explicit disposal proves abandonment for the matching change branch', () => {
  expect(recordedDisposal(change, 'work', [disposal])).toBe(true)
  expect(recordedDisposal(change, 'other', [disposal])).toBe(false)
})

test('a change-release archive cannot prove disposal', () => {
  expect(recordedDisposal(change, 'work', [{ ...disposal, reason: 'change-release' }])).toBe(false)
})

test('a disposal before the change existed cannot prove abandonment', () => {
  expect(
    recordedDisposal(change, 'work', [
      {
        ...disposal,
        disposed_at: '2026-12-28T23:59:59.999Z',
      },
    ]),
  ).toBe(false)
})
