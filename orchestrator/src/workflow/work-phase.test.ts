import { expect, test } from 'bun:test'
import { LIFECYCLE_FLOW_KINDS } from '../../../shared/lifecycle-contract.ts'
import { LIFECYCLE_STAGES } from '../../../shared/lifecycle-stages.ts'
import {
  epicWaitsForChildren,
  explores,
  fixesDefect,
  listedWork,
  plansTask,
  refuseFreshLegacyCompose,
  shipsBeforeCleanup,
  shipsBranch,
} from './work-phase.ts'

const questions = [shipsBranch, fixesDefect, epicWaitsForChildren, plansTask, explores]

test.each([
  ['ship-task', 'start', [true, false, false, false, false]],
  ['fix-defect', 'start', [false, true, false, false, false]],
  ['plan-task', 'start', [false, false, true, true, false]],
  ['plan-task', 'implement', [false, false, false, true, false]],
  ['explore', 'start', [false, false, false, false, true]],
  ['unknown', 'start', [false, false, false, false, false]],
] as const)('legacy %s at %s answers the phase questions', (workflow, step, expected) => {
  expect(questions.map((question) => question({ workflow, step }))).toEqual([...expected])
})

const shipping = ['review', 'gate', 'pull request', 'land', 'release', 'update', 'clean', 'close']
test.each(LIFECYCLE_FLOW_KINDS)('numbered %s flow answers the phase questions', (kind) => {
  for (const stage of LIFECYCLE_STAGES) {
    const flow = {
      change: { kind, taskKey: 'DEV-3157', outcome: null },
      attempts: [{ stage, step: 'start', status: 'running' as const }],
    }
    expect(questions.map((question) => question({ workflow: 'new-flow', flow }))).toEqual([
      shipping.includes(stage),
      kind === 'fix',
      kind === 'epic',
      kind === 'feature' || kind === 'fix',
      stage === 'explore',
    ])
  }
})

test('a flow returned to plan reads the open attempt and ignores its furthest stage', () => {
  const flow = {
    change: { kind: 'feature', taskKey: 'DEV-3157', outcome: null, currentStage: 'review' },
    attempts: [
      { stage: 'review', step: 'review', status: 'done' },
      { stage: 'plan', step: 'design', status: 'waiting' },
    ],
  } as const
  expect(shipsBranch({ workflow: 'ship-task', flow })).toBeFalse()
  expect(plansTask({ workflow: 'ship-task', flow })).toBeTrue()
})

test('a finished feature flow still counts as planned work', () => {
  const flow = {
    change: { kind: 'feature', taskKey: 'DEV-3157', outcome: 'done' },
    attempts: [{ stage: 'close', step: 'close-task', status: 'done' }],
  } as const
  expect(plansTask({ workflow: 'new-flow', flow })).toBeTrue()
  expect(shipsBranch({ workflow: 'new-flow', flow })).toBeFalse()
})

test('an unassigned explore flow never ships and cleanup ends a shipping tree hold', () => {
  const change = { kind: null, taskKey: null, outcome: null }
  const review = { stage: 'review', step: 'review', status: 'running' } as const
  const clean = { stage: 'clean', step: 'cleanup', status: 'running' } as const
  expect(shipsBranch({ workflow: 'ship-task', flow: { change, attempts: [review] } })).toBeFalse()
  for (const [attempt, keeps] of [
    [review, true],
    [clean, false],
  ] as const) {
    expect(
      shipsBeforeCleanup({
        workflow: 'new-flow',
        flow: { change: { ...change, kind: 'feature', taskKey: 'DEV-3157' }, attempts: [attempt] },
      }),
    ).toBe(keeps)
  }
})

test.each([
  ['epic', true],
  ['feature', false],
] as const)('a %s flow found by its number answers from its position', (kind, waits) => {
  const change = { kind, taskKey: 'DEV-3157', outcome: null }
  const attempt = { stage: 'open', step: 'start', status: 'running' } as const
  const row = { workflow_slug: 'plan-task', step_slug: 'start', position: { change, attempt } }
  expect(epicWaitsForChildren(listedWork(row))).toBe(waits)
  expect(
    epicWaitsForChildren(listedWork({ ...row, position: { change, attempt: null } })),
  ).toBeFalse()
})

test.each([
  ['explore', ['work --project fixture --mode explore']],
  ['plan-task', ['work --project fixture --mode feature', 'work --project fixture --mode epic']],
  ['fix-defect', ['work --project fixture --mode fix']],
  ['ship-task', ['work --project fixture --mode feature', 'work --project fixture --mode fix']],
] as const)('legacy %s has a flow remedy only when the trial is enabled', (workflow, options) => {
  expect(() => refuseFreshLegacyCompose(false, workflow, 'fixture', true)).not.toThrow()
  for (const option of options)
    expect(() => refuseFreshLegacyCompose(true, workflow, 'fixture', true)).toThrow(option)
})
