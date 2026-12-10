import { expect, test } from 'bun:test'
import { replacementConfigPath } from './config-path-replacements.ts'

test('legacy credential identities name their migrated config paths', () => {
  expect(
    [
      'postgres/owner/url',
      'postgres/actor/url',
      'better-auth/secret-key',
      'anthropic/oauth-token',
      'adanim/mcp-token',
      'alephbeis/mcp-token',
      'starship/mcp-token',
      'stopal/mcp-token',
    ].map(replacementConfigPath),
  ).toEqual([
    'postgres/owner/connection-url',
    'postgres/actor/connection-url',
    'better-auth/encryption-key',
    'claude-code/oauth/token',
    'adanim/mcp/token',
    'alephbeis/mcp/token',
    'starship/mcp/token',
    'stopal/mcp/token',
  ])
  expect(replacementConfigPath('fly/rehearsal/token')).toBe('fly/rehearsal/token')
})
