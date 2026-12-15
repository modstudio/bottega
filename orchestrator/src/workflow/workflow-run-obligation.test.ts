import { expect, test } from 'bun:test'
import { dispatchObligationRefusal, type StepRunObligation } from './workflow-run-obligation.ts'

const applyFindings = {
  slug: 'apply-findings',
  jobs: ['implement'],
  dispatch: 'required',
  dispatchWaivedBy: ['no-accepted-findings'],
} satisfies StepRunObligation

// DEV-2766 class A1.3 · bottega#3005 · flips in slice 7
test.failing(
  'a handoff carrying a branch also carries the chain that already satisfied the dispatch obligation',
  () => {
    expect(
      dispatchObligationRefusal({
        workflowKey: 'DEV-2905',
        cursorNumber: 2,
        selectedFloors: [],
        metWaiverFacts: [],
        step: applyFindings,
        earlierStepRuns: [{ number: 41, stepSlug: 'review-lenses' }],
      }),
    ).toBeNull()
  },
)

// DEV-2766 class A1.4 · bottega#3149 · flips in slice 7
test.failing(
  'a confirmation turn already applied by a continuation satisfies the apply-findings obligation',
  () => {
    expect(
      dispatchObligationRefusal({
        workflowKey: 'DEV-2905',
        cursorNumber: 2,
        selectedFloors: [],
        metWaiverFacts: [],
        step: applyFindings,
        earlierStepRuns: [{ number: 42, stepSlug: 'review-lenses' }],
      }),
    ).toBeNull()
  },
)
