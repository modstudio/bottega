import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { readMachineValue, setMachineValue } from '../../../shared/machine-config.ts'
import { installResolvedOverrideRequest } from '../../test/override-install.ts'
import { db } from '../database/db.ts'
import { installOverrideRequest } from '../refusal-override/refusal-override-pass.ts'
import type { ReviewFunnelVerdict } from '../review-funnel/decide-review-funnel.ts'
import { readLandingOverridesForBranch } from '../review-funnel/gather-funnel-facts.ts'
import { decideTriage } from '../review-funnel/review-funnel-admission-evidence.ts'
import { decideAdmission } from './admission-decision.ts'
import { type PullRequestChange, passTriageRefusalForChange } from './pr-admission.ts'

let previousMachineId: string | undefined
beforeAll(() => {
  previousMachineId = String(readMachineValue('machine.id') ?? '') || undefined
  setMachineValue('machine.id', '01990000-0000-7000-8000-0000000000aa')
})
// The identity is process-wide; a later file's fixtures captured the earlier one at import.
afterAll(() => {
  if (previousMachineId) setMachineValue('machine.id', previousMachineId)
})
afterEach(() => installOverrideRequest(null))

const BRANCH = 'DEV-2806-admission'
const identity = { patchId: 'patch', zeroContextPatchId: 'patch' }

function verdictFor(head: string): ReviewFunnelVerdict {
  return {
    policyVersion: 'builtin',
    mode: 'evaluate',
    change: {
      project: 'admission-fixture',
      taskKey: 'DEV-2806',
      branch: BRANCH,
      head,
      patchId: 'patch',
      pathSet: '["a.ts"]',
      paths: ['a.ts'],
    },
    tier: { tier: 3, risk: 1, size: 1, firm: false, lowered: false, reasons: [] },
    budget: { roundsUsed: 0, ceiling: 3, atCeiling: false },
    selection: { mode: 'evaluate', lenses: [] },
    lenses: [],
    owed: { lenses: [], emptyBy: 'fixture declares no review owed' },
    next: { action: 'dispatch' },
    remedy: 'review',
  } as unknown as ReviewFunnelVerdict
}

test('the admission decision credits a recorded override to the pushed tip and to the rebased tip', () => {
  const database = db()
  const project = database
    .query<{ record_id: string }, []>(
      `INSERT INTO project (record_id,name,path,stack,canon,settings,retired_at)
       VALUES ('01990000-0000-7000-8000-0000000000d1','admission-fixture','/tmp/admission-fixture',NULL,0,'{"trunk":"main"}',NULL)
       RETURNING record_id`,
    )
    .get()!
  const change: PullRequestChange = {
    project: {
      recordId: project.record_id,
      name: 'admission-fixture',
      path: '/tmp/admission-fixture',
      stack: null,
      canon: false,
      retiredAt: null,
      settings: { trunk: 'main' },
    },
    branch: BRANCH,
    tip: 'tip-before',
    base: 'base',
    tree: 'tree-before',
    group: { project: 'admission-fixture', branch: BRANCH, ...identity, pathSet: ['a.ts'] },
    tier: 3,
    applicability: { lenses: ['correctness'] },
  }
  const triage = decideTriage({
    ...identity,
    pathSet: '["a.ts"]',
    tier: 3,
    applicableReview: { lenses: ['correctness'] },
    branchOwnerSession: null,
    reviews: [],
    branchReviewGroups: [],
    reads: [],
  })
  expect(triage.complete).toBe(false)

  expect(
    decideAdmission(
      verdictFor('tip-before'),
      readLandingOverridesForBranch(database, 'admission-fixture', BRANCH),
    ).complete,
  ).toBe(false)

  installResolvedOverrideRequest({
    code: 'pull-request.triage-incomplete',
    type: 'user',
    reason: 'the user accepted this change',
    rulingId: null,
  })
  expect(
    passTriageRefusalForChange(
      change,
      { reviewBudget: { atCeiling: true, roundsUsed: 3, ceiling: 3 }, triage },
      database,
    ),
  ).toBe(true)

  const overrides = readLandingOverridesForBranch(database, 'admission-fixture', BRANCH)
  const pushed = decideAdmission(verdictFor('tip-before'), overrides)
  expect(pushed.complete).toBe(true)
  expect(pushed.overrideId).not.toBeNull()
  // A rebase moves the tip and tree but keeps the patch identity the override is credited by.
  const rebased = decideAdmission(verdictFor('tip-after-rebase'), overrides)
  expect(rebased.complete).toBe(true)
  expect(rebased.overrideId).toBe(pushed.overrideId)
})
