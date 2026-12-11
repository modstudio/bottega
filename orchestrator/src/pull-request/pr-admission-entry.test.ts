import { afterEach, expect, test } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Command } from 'commander'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { createPullRequestCommand, refuseRemovedCreateFlags } from '../commands/pull-request.ts'
import { db } from '../database/db.ts'
import { installOverrideRequest } from '../refusal-override/refusal-override-pass.ts'
import type { ReviewFunnelVerdict } from '../review-funnel/decide-review-funnel.ts'
import { readLandingOverridesForBranch } from '../review-funnel/gather-funnel-facts.ts'
import type { TriageDecision } from '../review-funnel/review-funnel-admission-evidence.ts'
import { decideAdmission } from './admission-decision.ts'
import {
  type PullRequestChange,
  passTriageRefusalForChange,
  recordTriageOverride,
} from './pr-admission.ts'

const CODE = 'pull-request.triage-incomplete'
const NEW_FORM = `${PLATFORM_SLUG} --override ${CODE} --reason <why> [--ruling <question id>] pr create`

afterEach(() => installOverrideRequest(null))

const ask = (type: 'user' | 'bypass') =>
  installOverrideRequest({ code: CODE, type, reason: 'the remaining gap is safe', rulingId: null })

function change(name: string): PullRequestChange {
  const recordId = db()
    .query<{ record_id: string }, [string, string]>(
      `INSERT INTO project (record_id,name,path,stack,canon,settings,retired_at)
       VALUES (lower(hex(randomblob(4))) || char(45) || lower(hex(randomblob(2))) || char(45,55) || substr(lower(hex(randomblob(2))),2) || char(45,56) || substr(lower(hex(randomblob(2))),2) || char(45) || lower(hex(randomblob(6))),?,?,NULL,0,'{"trunk":"main"}',NULL)
       RETURNING record_id`,
    )
    .get(name, `/tmp/${name}`)!.record_id
  return {
    project: {
      recordId,
      name,
      path: `/tmp/${name}`,
      stack: null,
      canon: false,
      retiredAt: null,
      settings: { trunk: 'main' },
    },
    branch: 'DEV-2799-entry',
    tip: 'tip-1',
    base: 'base',
    tree: 'tree-1',
    group: {
      project: name,
      branch: 'DEV-2799-entry',
      patchId: 'patch',
      zeroContextPatchId: 'patch',
      pathSet: ['a.ts'],
    },
    tier: 3,
    applicability: { lenses: ['correctness'] },
  }
}

const triage = (over: Partial<Extract<TriageDecision, { complete: false }>> = {}): TriageDecision =>
  ({
    complete: false,
    snapshot: {
      reviewRecordIds: ['review-3'],
      patchId: 'patch',
      tier: 3,
      lensRounds: 1,
      findingCount: 0,
      admissionPath: 'exact_review',
      readRecordId: null,
    },
    missingReview: false,
    unfinishedReviewNumbers: [],
    undisposedFindings: [],
    missingLenses: [{ lens: 'correctness', recordedOnBranch: false, newlyTouchedPaths: [] }],
    missingSecondOpinion: null,
    architectReadRequired: false,
    earlierReviewNumber: null,
    earlierReviewTier: null,
    finalTierRaised: false,
    noCompleteReviewRound: false,
    ...over,
  }) as TriageDecision

const verdict = (
  subject: PullRequestChange,
  action: 'dispatch' | 'admit',
  overridden: string[],
): ReviewFunnelVerdict => ({
  policyVersion: 'builtin',
  mode: 'evaluate',
  change: {
    project: subject.project.name,
    taskKey: 'DEV-2799',
    branch: subject.branch,
    head: subject.tip,
    patchId: 'patch',
    zeroContextPatchId: 'patch',
    pathSet: '["a.ts"]',
    paths: ['a.ts'],
  },
  tier: { tier: 3, risk: 3, size: 1, firm: false, lowered: false, reasons: [] },
  budget: { roundsUsed: 3, ceiling: 3, atCeiling: true },
  selection: { mode: 'evaluate', lenses: [] },
  lenses: overridden.length
    ? overridden.map((lens) => ({ lens, status: 'overridden', reason: 'overridden' }))
    : [{ lens: 'correctness', status: 'owed', reason: 'initial' }],
  next: action === 'admit' ? { action } : { action, lenses: ['correctness'] },
  remedy: `${PLATFORM_SLUG} pr create`,
})

const rows = () =>
  db()
    .query(
      'SELECT code,type,attribution,missing_lenses,subject_kind,subject_id,project,branch,tip,tree,patch_id FROM refusal_override',
    )
    .all()

test('a user override admits a change with owed lenses and records its landing facts once', () => {
  const subject = change('entry-user')
  const budget = { atCeiling: false, roundsUsed: 1, ceiling: 3 }
  ask('user')
  expect(
    passTriageRefusalForChange(subject, { reviewBudget: budget, triage: triage() }, db()),
  ).toBe(true)
  expect(rows()).toEqual([
    {
      code: CODE,
      type: 'user',
      attribution: 'operator',
      missing_lenses: '[]',
      subject_kind: 'pull-request',
      subject_id: 'DEV-2799-entry@tip-1',
      project: 'entry-user',
      branch: 'DEV-2799-entry',
      tip: 'tip-1',
      tree: 'tree-1',
      patch_id: 'patch',
    },
  ])
  const overrides = readLandingOverridesForBranch(db(), 'entry-user', 'DEV-2799-entry')
  expect(decideAdmission(verdict(subject, 'dispatch', []), overrides).complete).toBe(true)
})

test('an agent bypass at the round ceiling admits waivable gaps with the missing lenses', () => {
  const subject = change('entry-ceiling')
  ask('bypass')
  expect(
    passTriageRefusalForChange(
      subject,
      { reviewBudget: { atCeiling: true, roundsUsed: 3, ceiling: 3 }, triage: triage() },
      db(),
    ),
  ).toBe(true)
  expect(rows()).toMatchObject([
    { type: 'bypass', attribution: 'architect-ceiling', missing_lenses: '["correctness"]' },
  ])
  const overrides = readLandingOverridesForBranch(db(), 'entry-ceiling', 'DEV-2799-entry')
  expect(decideAdmission(verdict(subject, 'admit', ['correctness']), overrides).complete).toBe(true)
})

test('an agent bypass before the ceiling is refused and spends nothing', () => {
  const subject = change('entry-early')
  ask('bypass')
  expect(() =>
    passTriageRefusalForChange(
      subject,
      { reviewBudget: { atCeiling: false, roundsUsed: 2, ceiling: 3 }, triage: triage() },
      db(),
    ),
  ).toThrow('pull-request.ceiling-ruling-before-ceiling')
  expect(rows()).toEqual([])
  // The pass is still unspent: the same command may pass once the ceiling holds.
  expect(
    passTriageRefusalForChange(
      subject,
      { reviewBudget: { atCeiling: true, roundsUsed: 3, ceiling: 3 }, triage: triage() },
      db(),
    ),
  ).toBe(true)
})

test('a second pass in one command is refused', () => {
  const subject = change('entry-second')
  const input = {
    reviewBudget: { atCeiling: false, roundsUsed: 1, ceiling: 3 },
    triage: triage(),
  }
  ask('user')
  passTriageRefusalForChange(subject, input, db())
  expect(() => passTriageRefusalForChange(subject, input, db())).toThrow('second pass')
  expect(rows()).toHaveLength(1)
})

test('refuses a secret-shaped pr override reason before resolving the checkout', () => {
  expect(() =>
    recordTriageOverride('token=ghp_123456789012345678901234567890123456', true),
  ).toThrow('reason resembles a secret')
})

test('no override request leaves the triage refusal in place', () => {
  expect(
    passTriageRefusalForChange(
      change('entry-none'),
      { reviewBudget: { atCeiling: true, roundsUsed: 3, ceiling: 3 }, triage: triage() },
      db(),
    ),
  ).toBe(false)
  expect(rows()).toEqual([])
})

test('each removed create flag is refused with the refusal that names the new form', async () => {
  const cases: Record<string, Parameters<typeof refuseRemovedCreateFlags>[0]> = {
    '--override-triage': { overrideTriage: 'why' },
    '--ceiling-ruling': { ceilingRuling: 'why' },
    '--from-operator': { fromOperator: true },
  }
  for (const [flag, options] of Object.entries(cases)) {
    expect(() => refuseRemovedCreateFlags(options), flag).toThrow(NEW_FORM)
    expect(() => refuseRemovedCreateFlags(options), flag).toThrow(
      'refusal: pull-request.create-flag-removed',
    )
    let created = false
    await expect(
      createPullRequestCommand([], options, undefined, async () => {
        created = true
        return { output: '', overrideId: null }
      }),
      flag,
    ).rejects.toThrow(NEW_FORM)
    expect(created, flag).toBe(false)
  }
  expect(() => refuseRemovedCreateFlags({})).not.toThrow()
  expect(rows()).toEqual([])
})

test('the removed flags are declared hidden on pr create', async () => {
  const program = new Command()
  ;(await import('../commands/pull-request.ts')).register(program)
  const create = program.commands
    .find((c) => c.name() === 'pr')!
    .commands.find((c) => c.name() === 'create')!
  for (const flag of ['--override-triage', '--ceiling-ruling', '--from-operator']) {
    expect(create.options.find((option) => option.long === flag)?.hidden, flag).toBe(true)
  }
})

function productionSources(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name)
    if (statSync(path).isDirectory()) return productionSources(path)
    return name.endsWith('.ts') && !name.endsWith('.test.ts') ? [path] : []
  })
}

test('only the two hidden refusing options mention the removed create flags', () => {
  const source = fileURLToPath(new URL('..', import.meta.url))
  const mentions = productionSources(source).filter((path) => {
    const text = readFileSync(path, 'utf8')
    return text.includes('--override-triage') || text.includes('--ceiling-ruling ')
  })
  expect(mentions.map((path) => path.slice(source.length))).toEqual(['commands/pull-request.ts'])
})

test('a worker session cannot pass the triage refusal and nothing is spent', () => {
  const previous = process.env.BOTTEGA_DEPTH
  process.env.BOTTEGA_DEPTH = '1'
  try {
    ask('user')
    expect(() =>
      passTriageRefusalForChange(
        change('depth'),
        { reviewBudget: { atCeiling: true, roundsUsed: 3, ceiling: 3 }, triage: triage() },
        db(),
      ),
    ).toThrow('pull-request.triage-override-architect-only')
  } finally {
    if (previous === undefined) delete process.env.BOTTEGA_DEPTH
    else process.env.BOTTEGA_DEPTH = previous
  }
})
