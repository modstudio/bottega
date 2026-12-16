import { expect, test } from 'bun:test'
import {
  BRANCH_DISPOSAL_REASONS,
  BRANCH_DISPOSAL_RECORD_REASONS,
  decideBranchDisposal,
  disposalTaskState,
} from './branch-disposal-decision.ts'

test('change-release is record-only and cannot be supplied to the disposal verb', () => {
  expect(BRANCH_DISPOSAL_RECORD_REASONS).toContain('change-release')
  expect(BRANCH_DISPOSAL_REASONS).not.toContain('change-release' as never)
})

const facts = (overrides: Partial<Parameters<typeof decideBranchDisposal>[0]> = {}) => ({
  runMinted: true,
  probeOnly: false,
  systemJobMinted: false,
  contentLanded: false,
  refExists: true,
  liveRun: false,
  checkedOut: false,
  taskStatus: 'closed',
  uniqueWork: true,
  operator: false,
  supersededTargetNamed: true,
  ...overrides,
})

test('branch disposal refuses every protected condition', () => {
  expect(decideBranchDisposal(facts({ refExists: false }))).toEqual({
    eligible: false,
    reason: 'missing-ref',
  })
  expect(decideBranchDisposal(facts({ runMinted: false, refExists: false }))).toEqual({
    eligible: false,
    reason: 'missing-ref',
  })
  expect(decideBranchDisposal(facts({ runMinted: false }))).toEqual({
    eligible: false,
    reason: 'not-run-minted',
  })
  expect(decideBranchDisposal(facts({ liveRun: true }))).toEqual({
    eligible: false,
    reason: 'live-owner',
  })
  expect(decideBranchDisposal(facts({ checkedOut: true }))).toEqual({
    eligible: false,
    reason: 'live-owner',
  })
  expect(decideBranchDisposal(facts({ taskStatus: 'open' }))).toEqual({
    eligible: false,
    reason: 'open-task',
  })
  expect(decideBranchDisposal(facts({ uniqueWork: false }))).toEqual({
    eligible: false,
    reason: 'proved-safe',
  })
  expect(decideBranchDisposal(facts({ supersededTargetNamed: false }))).toEqual({
    eligible: false,
    reason: 'superseded-target-missing',
  })
})

test('normalized active, unknown, and unverified statuses stay open', () => {
  const observations = [
    {
      raw: 'In Progress',
      category: 'active' as const,
      lastSeen: '2026-11-02T12:00:00.000Z',
      verified: true,
      detail: 'In Progress',
    },
    { raw: 'Mystery', category: null, lastSeen: null, verified: false, detail: 'unknown' },
    { raw: null, category: null, lastSeen: null, verified: false, detail: 'unverified' },
  ]
  for (const observation of observations) {
    expect(disposalTaskState(observation)).toBe('open')
    expect(decideBranchDisposal(facts({ taskStatus: disposalTaskState(observation) }))).toEqual({
      eligible: false,
      reason: 'open-task',
    })
  }
})

test('operator authority is narrow to an open task with unique work', () => {
  expect(decideBranchDisposal(facts({ taskStatus: 'open', operator: true }))).toEqual({
    eligible: true,
  })
})

test('probe-only disposal bypasses only the open-task refusal', () => {
  expect(decideBranchDisposal(facts({ taskStatus: 'open', probeOnly: true }))).toEqual({
    eligible: true,
  })
  expect(decideBranchDisposal(facts({ taskStatus: 'open', probeOnly: false }))).toEqual({
    eligible: false,
    reason: 'open-task',
  })
  expect(decideBranchDisposal(facts({ probeOnly: true, liveRun: true }))).toEqual({
    eligible: false,
    reason: 'live-owner',
  })
  expect(decideBranchDisposal(facts({ probeOnly: true, checkedOut: true }))).toEqual({
    eligible: false,
    reason: 'live-owner',
  })
  expect(decideBranchDisposal(facts({ probeOnly: true, uniqueWork: false }))).toEqual({
    eligible: false,
    reason: 'proved-safe',
  })
  expect(decideBranchDisposal(facts({ probeOnly: true, refExists: false }))).toEqual({
    eligible: false,
    reason: 'missing-ref',
  })
})

test('a system-job branch bypasses the open task only when its content is landed', () => {
  expect(
    decideBranchDisposal(facts({ taskStatus: 'open', systemJobMinted: true, contentLanded: true })),
  ).toEqual({ eligible: true })
  expect(
    decideBranchDisposal(
      facts({ taskStatus: 'open', systemJobMinted: true, contentLanded: false }),
    ),
  ).toEqual({ eligible: false, reason: 'open-task' })
})
