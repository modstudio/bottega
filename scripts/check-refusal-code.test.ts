import { expect, test } from 'bun:test'
import {
  REFUSAL_CODE_PATTERN,
  refusalCodeFindings,
  refusalCodeViolations,
} from './check-refusal-code.ts'

const file = (body: string) => ({
  'orchestrator/src/example.ts': `import { refusal, uncodedRefusal } from '../../shared/refusal.ts'\n${body}`,
})

test('accepts the ruled refusal code shape', () => {
  expect(REFUSAL_CODE_PATTERN.test('pull-request.x')).toBeTrue()
  expect(REFUSAL_CODE_PATTERN.test('review-funnel.ceiling-ruling')).toBeTrue()
  expect(REFUSAL_CODE_PATTERN.test('Pull.x')).toBeFalse()
  expect(REFUSAL_CODE_PATTERN.test('review')).toBeFalse()
})

test('refuses malformed, non-literal, duplicate, and missed-rename codes', () => {
  const findings = refusalCodeFindings(
    file(`
      refusal('Pull.x', 'bad shape')
      refusal(code, 'non literal')
      refusal('module.duplicate', 'first')
      refusal('module.duplicate', 'second')
      refusal('refusing x: y', 'missed rename')
    `),
  )
  expect(refusalCodeViolations(findings, { uncodedCount: 0 })).toHaveLength(4)
})

test('passes at the uncoded baseline and refuses a rise or unrecorded fall', () => {
  const findings = refusalCodeFindings(file(`uncodedRefusal('legacy')`))
  expect(refusalCodeViolations(findings, { uncodedCount: 1 })).toEqual([])
  expect(refusalCodeViolations(findings, { uncodedCount: 0 })).toEqual([
    'uncoded refusal count rose from 0 to 1; the baseline may only fall',
  ])
  expect(refusalCodeViolations(findings, { uncodedCount: 2 })).toEqual([
    'uncoded refusal baseline may only shrink; lower uncodedCount in scripts/quality/refusal-code.json from 2 to 1',
  ])
})
