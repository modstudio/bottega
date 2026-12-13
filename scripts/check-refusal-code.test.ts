import { expect, test } from 'bun:test'
import { REFUSAL_CODE_PATTERN, refusalCodeFindings } from './check-refusal-code.ts'

const file = (body: string) => ({
  'orchestrator/src/example.ts': `import { refusal } from '../../shared/refusal.ts'\n${body}`,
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
  expect(findings).toHaveLength(4)
})
