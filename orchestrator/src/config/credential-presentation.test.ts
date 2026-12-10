import { expect, test } from 'bun:test'
import { credentialHint } from './credential-presentation.ts'

test('hints mask only long values', () => {
  expect(credentialHint('12345678901234567890')).toBe('1234…7890')
  expect(credentialHint('short')).toBe('5 characters')
})
