import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { decideTriageOverride } from './override-decision.ts'

const triage = (
  values: Partial<NonNullable<Parameters<typeof decideTriageOverride>[0]['triage']>> = {},
) => ({
  complete: false,
  unfinishedReviewNumbers: [],
  undisposedFindings: [],
  missingLenses: ['safety', 'craft'],
  architectReadRequired: false,
  hasNonLensGap: false,
  nonLensGaps: [],
  ...values,
})

const commandName = PLATFORM_SLUG

test('an architect ceiling ruling records its attribution and remaining lenses', () => {
  expect(
    decideTriageOverride({
      requestedType: 'bypass',
      commandName,
      reviewBudget: { atCeiling: true, roundsUsed: 3, ceiling: 3 },
      triage: triage(),
    }),
  ).toEqual({
    kind: 'accept',
    attribution: 'architect-ceiling',
    missingLenses: ['craft', 'safety'],
  })
})

test('ordinary triage overrides keep operator attribution below the ceiling', () => {
  expect(
    decideTriageOverride({
      requestedType: 'user',
      commandName,
      triage: triage({ missingLenses: ['craft'] }),
    }),
  ).toEqual({
    kind: 'accept',
    attribution: 'operator',
    missingLenses: [],
  })
})

test('an architect ceiling ruling refuses unfinished reviews and undisposed findings', () => {
  const input = {
    requestedType: 'bypass' as const,
    commandName,
    reviewBudget: { atCeiling: false, roundsUsed: 2, ceiling: 3 },
  }
  expect(
    decideTriageOverride({ ...input, triage: triage({ unfinishedReviewNumbers: [4] }) }),
  ).toEqual({
    kind: 'refuse',
    reason: `refusing architect ceiling ruling while reviews are unfinished; cleared by: ${commandName} review complete 4`,
  })
  expect(
    decideTriageOverride({
      ...input,
      triage: triage({ undisposedFindings: [{ reviewNumber: 3, ordinal: 2 }] }),
    }),
  ).toEqual({
    kind: 'refuse',
    reason: `refusing architect ceiling ruling while findings are undisposed; cleared by: ${commandName} review triage 3 2 <disposition>`,
  })
})

test('an architect ceiling ruling requires review round budget facts', () => {
  expect(
    decideTriageOverride({
      requestedType: 'bypass',
      commandName,
      triage: triage(),
    }),
  ).toEqual({
    kind: 'refuse',
    reason: 'refusing architect ceiling ruling without review round budget facts',
  })
})

test('the refusal raised without operator attribution carries its own code', () => {
  const decision = decideTriageOverride({
    fromOperator: false,
    commandName,
    overrideReason: 'ordinary',
    reviewBudget: { atCeiling: false, roundsUsed: 1, ceiling: 3 },
    triage: triage(),
  })
  expect(decision).toMatchObject({
    kind: 'refuse',
    reason: expect.stringContaining('refusal: pull-request.override-without-operator'),
  })
})

test('an override without the operator flag is refused and names the entry form', () => {
  const base = {
    fromOperator: false,
    commandName,
    reviewBudget: { atCeiling: false, roundsUsed: 1, ceiling: 3 },
    triage: triage(),
  }
  expect(decideTriageOverride(base)).toEqual({ kind: 'none' })
  expect(decideTriageOverride({ ...base, overrideReason: 'ordinary' })).toMatchObject({
    kind: 'refuse',
    reason: expect.stringContaining('--override pull-request.triage-incomplete'),
  })
})

test('a bypass before the ceiling refuses with the entry remedy', () => {
  const decision = decideTriageOverride({
    requestedType: 'bypass',
    commandName,
    reviewBudget: { atCeiling: false, roundsUsed: 1, ceiling: 3 },
    triage: triage(),
  })
  if (decision.kind !== 'refuse') throw new Error('expected a refusal')
  expect(decision.reason).toContain('refusal: pull-request.ceiling-ruling-before-ceiling')
  expect(decision.reason).toContain('--override pull-request.triage-incomplete')
})
