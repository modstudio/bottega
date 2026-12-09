import { expect, test } from 'bun:test'
import { READONLY_LENS_DENY_PATHS } from './sandbox.ts'

test('the readonly deny list includes macOS and Linux secret stores', () => {
  expect(READONLY_LENS_DENY_PATHS).toEqual([
    '~/.ssh',
    '~/.aws',
    '~/.claude/.env',
    '~/.config/gcloud',
    '~/Library/Keychains/login.keychain',
    '~/Library/Keychains/login.keychain-db',
    '~/.local/share/keyrings',
    '~/.local/share/kwalletd',
  ])
})
