import { describe, expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { ReviewSettings } from '../project/project-injection.ts'
import { decideAdmission } from '../pull-request/admission-decision.ts'
import { applicableReview } from '../review/review-applicability.ts'
import { decideReviewOwedFloor } from '../workflow/workflow-review-owed-decision.ts'
import { decideReviewFunnel, type ReviewFunnelFacts } from './decide-review-funnel.ts'
import { decideTriage, type TriageEvidence } from './review-funnel-admission-evidence.ts'
import { DEFAULT_REVIEW_FUNNEL_POLICY } from './review-funnel-policy.ts'

const PATHS = ['src/new.ts']

const risk = (tier: 0 | 1 | 2) => ({
  unlisted: tier,
  paths: [
    {
      pattern: '^src/',
      tier: tier === 0 ? (1 as const) : tier,
      reason: 'fixture',
      ...(tier === 0 ? {} : { firm: true as const }),
    },
  ],
})

const facts = (
  review: ReviewSettings,
  tier: 0 | 1 | 2,
  overrides: Partial<ReviewFunnelFacts> = {},
): ReviewFunnelFacts => ({
  stack: null,
  change: {
    project: 'fixture',
    taskKey: 'DEV-2937',
    branch: 'DEV-2937-fixture',
    head: 'abc1234',
    patchId: 'current-patch',
    zeroContextPatchId: 'current-patch',
    pathSet: JSON.stringify(PATHS),
    paths: PATHS,
  },
  files: [{ path: PATHS[0]!, insertions: tier === 0 ? 1 : 40, deletions: 0 }],
  review: { ...review, risk: risk(tier) },
  branchReviews: [],
  postFix: { completed: null },
  rounds: [],
  currentRoundIdentity: null,
  lensStates: [],
  exactRead: false,
  readCreditsRound: false,
  ceilingRuling: false,
  overriddenLenses: [],
  triageComplete: false,
  admissionGap: {
    unfinishedReviewNumbers: [],
    undisposedFindings: [],
    missingLenses: [],
    architectReadRequired: false,
    nonLensGaps: [],
  },
  ...overrides,
})

const triageEvidence = (
  tier: 0 | 1 | 2 | 3,
  review: ReviewSettings | undefined,
): TriageEvidence => ({
  patchId: 'current-patch',
  pathSet: JSON.stringify(PATHS),
  tier,
  applicableReview: applicableReview(tier, PATHS, review),
  branchOwnerSession: null,
  reviews: [],
  branchReviewGroups: [],
  reads: [],
})

type Shape = { name: string; tier: 1 | 2; review: ReviewSettings; emptyBy?: string }

const SHAPES: Shape[] = [
  { name: 'an empty declaration', tier: 1, review: { lenses: [] } },
  {
    name: 'a lens scoped to paths no changed path matches',
    tier: 1,
    review: { lenses: [{ lens: 'ui', paths: ['web/**'] }] },
    emptyBy: 'lens ui is declared for web/** and no changed path matches',
  },
  {
    name: 'every lens gated above the tier',
    tier: 1,
    review: { lenses: [{ lens: 'correctness', minTier: 2 }] },
  },
  {
    name: 'unscoped lenses skipped',
    tier: 2,
    review: { lenses: [{ lens: 'craft' }], unscopedLenses: 'skip' },
  },
]

describe.each(SHAPES)('$name owes no lens', ({ tier, review, emptyBy }) => {
  const verdict = decideReviewFunnel(facts(review, tier), DEFAULT_REVIEW_FUNNEL_POLICY)

  test('the review concern declares a source only for the path-scoped exclusion', () => {
    expect(applicableReview(tier, PATHS, review).emptyBy).toBe(emptyBy)
    expect(verdict.owed).toEqual({ lenses: [], ...(emptyBy ? { emptyBy } : {}) })
  })

  test('admission admits and names the source, or refuses with the remedy', () => {
    const admission = decideAdmission(verdict, [])
    if (emptyBy) {
      expect(verdict.next.action).toBe('admit')
      expect(admission).toMatchObject({ complete: true, owedNothingBy: emptyBy })
      return
    }
    expect(verdict.next.action).toBe('declare-lenses')
    expect(admission.complete).toBeFalse()
    expect(verdict.remedy).toContain('declare a lens set for the project')
    expect(verdict.remedy).toContain('--override pull-request.triage-incomplete')
  })

  test('the review-owed floor allows with the source, or refuses naming the remedy', () => {
    const floor = decideReviewOwedFloor(verdict)
    if (emptyBy) return expect(floor).toEqual({ action: 'allow', owedNothingBy: emptyBy })
    expect(floor).toMatchObject({ action: 'refuse' })
    if (floor.action !== 'refuse') return
    expect(floor.message).toContain('the review declaration produced no lens for this change')
    expect(floor.message).toContain('declare a lens set for the project')
  })

  test('the triage decision completes naming the source, or is unproven', () => {
    const triage = decideTriage(triageEvidence(tier, review))
    if (emptyBy) {
      expect(triage).toMatchObject({ complete: true, snapshot: { owedNothingBy: emptyBy } })
      return
    }
    expect(triage).toMatchObject({ complete: false, emptyReviewUnproven: true })
  })
})

describe('tier zero', () => {
  const review: ReviewSettings = { lenses: [{ lens: 'correctness' }] }
  const verdict = decideReviewFunnel(
    facts(review, 0, { exactRead: true }),
    DEFAULT_REVIEW_FUNNEL_POLICY,
  )

  test('admits and names the tier-zero source', () => {
    expect(verdict.tier.tier).toBe(0)
    expect(verdict.next.action).toBe('admit')
    expect(decideAdmission(verdict, [])).toMatchObject({
      complete: true,
      owedNothingBy: 'tier 0: no review owed at this size',
    })
    expect(decideReviewOwedFloor(verdict)).toEqual({
      action: 'allow',
      owedNothingBy: 'tier 0: no review owed at this size',
    })
  })

  test('the triage decision names the source on an owner read', () => {
    const evidence = {
      ...triageEvidence(0, review),
      reads: [
        {
          recordId: 'read-1',
          patchId: 'current-patch',
          pathSet: JSON.stringify(PATHS),
          recordedAt: '2026-12-20T00:00:00Z',
          sessionId: 'session-1',
        },
      ],
    }
    expect(decideTriage(evidence)).toMatchObject({
      complete: true,
      snapshot: { owedNothingBy: 'tier 0: no review owed at this size' },
    })
  })
})

describe('a nonempty required lens set', () => {
  const owed = {
    owed: { lenses: ['correctness', 'craft'] },
    change: { project: 'fixture' },
    remedy: `${PLATFORM_SLUG} run start review-lens`,
  }

  test('with one lens not completed is refused as before', () => {
    expect(
      decideReviewOwedFloor({
        ...owed,
        lenses: [
          { lens: 'correctness', status: 'satisfied' },
          { lens: 'craft', status: 'owed' },
        ],
      }),
    ).toMatchObject({ action: 'refuse', message: expect.stringContaining('craft (owed)') })
  })

  test('with a lens that holds no status is unproven rather than not applicable', () => {
    const floor = decideReviewOwedFloor({
      ...owed,
      lenses: [{ lens: 'correctness', status: 'satisfied' }],
    })
    expect(floor).toMatchObject({
      action: 'refuse',
      message: expect.stringContaining('craft'),
    })
  })

  test('an owed lens dispatches and is not read as unproven', () => {
    const verdict = decideReviewFunnel(
      facts({ lenses: [{ lens: 'correctness' }] }, 1, {
        postFix: { completed: null },
      }),
      DEFAULT_REVIEW_FUNNEL_POLICY,
    )
    expect(verdict.lenses.find(({ lens }) => lens === 'correctness')?.status).toBe('owed')
    expect(verdict.next.action).toBe('dispatch')
  })
})

describe('a relevant set the round plan asks nothing of', () => {
  const review: ReviewSettings = { lenses: [{ lens: 'craft' }] }
  const completed = {
    number: 1,
    identity: null,
    launchKey: null,
    runIds: [],
    pathsByLens: { craft: PATHS },
  }
  const withPostFix = (postFix: ReviewFunnelFacts['postFix']) =>
    decideReviewFunnel(facts(review, 1, { postFix }), DEFAULT_REVIEW_FUNNEL_POLICY)

  test('a read comparison that needs no round admits and names the decision', () => {
    const verdict = withPostFix({ completed, reviewedTip: 'abc', fixFiles: [] })
    expect(verdict.owed).toEqual({
      lenses: [],
      emptyBy: 'no lens round is required (no-round-needed)',
    })
    expect(decideAdmission(verdict, [])).toMatchObject({ complete: true })
  })

  test('a failed comparison proves nothing and is refused with its own condition', () => {
    const verdict = withPostFix({
      completed,
      reviewedTip: 'abc',
      fixFiles: [],
      comparisonError: 'git diff failed',
    })
    expect(verdict.owed.emptyBy).toBeUndefined()
    expect(decideAdmission(verdict, []).complete).toBeFalse()
    const floor = decideReviewOwedFloor(verdict)
    expect(floor).toMatchObject({ action: 'refuse' })
    if (floor.action === 'refuse')
      expect(floor.message).toContain('the post-fix comparison is comparison-failed')
  })

  test('a re-lens that touched a tier-3 path is never named a decided empty round', () => {
    const tierThree = {
      unlisted: 0 as const,
      paths: [{ pattern: '^src/', tier: 3 as const, reason: 'fixture', firm: true as const }],
    }
    const verdict = decideReviewFunnel(
      {
        ...facts(review, 2, {
          postFix: {
            completed,
            reviewedTip: 'abc',
            fixFiles: [{ path: PATHS[0]!, insertions: 1, deletions: 0 }],
          },
        }),
        review: { ...review, risk: tierThree },
      },
      DEFAULT_REVIEW_FUNNEL_POLICY,
    )
    expect(verdict.owed.emptyBy).toBeUndefined()
    expect(verdict.owed.unprovenBy).toContain('re-lens')
  })
})
