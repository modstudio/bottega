import { expect, test } from 'bun:test'
import { githubTokenSetRemedy } from './setup-github-token.ts'

test('every config set the github token remedy prints carries a type and the account one a reach', () => {
  const remedy = githubTokenSetRemedy()
  const commands = remedy.match(/config set github\/token[^()]*/g) ?? []
  expect(commands).toHaveLength(2)
  for (const command of commands) expect(command).toContain('--type token')
  expect(commands[0]).toContain('--account --reach all')
})
