import { expect, test } from 'bun:test'
import { isOverrideRule, overrideRule } from './override-rule.ts'

test('the canonical rule spelling is recognised and nothing else is', () => {
  expect(overrideRule('doc.word-limit')).toBe('Override(doc.word-limit)')
  expect(isOverrideRule(overrideRule('doc.word-limit'))).toBe(true)
  expect(isOverrideRule('Bash(ls)')).toBe(false)
  expect(isOverrideRule('Override(unclosed')).toBe(false)
})
