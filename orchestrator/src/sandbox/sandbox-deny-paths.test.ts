import { expect, test } from 'bun:test'
import { READONLY_LENS_DENY_PATHS } from './worker-deny-read-paths.ts'

test('the readonly deny list includes Linux secret stores', () => {
  expect(READONLY_LENS_DENY_PATHS).toContain('~/.local/share/keyrings')
  expect(READONLY_LENS_DENY_PATHS).toContain('~/.local/share/kwalletd')
})
