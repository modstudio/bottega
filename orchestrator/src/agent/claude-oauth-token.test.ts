import { expect, test } from 'bun:test'
import { ConfigClientError } from '../../../shared/config-client.ts'
import { HostedSecretError } from '../../../shared/hosted-secrets.ts'
import { CLAUDE_OAUTH_IDENTITY, claudeOAuthTokenEnvironment } from './claude-oauth-token.ts'

const resolved = async () => ({ state: 'resolved' as const, value: 'fake_claude_oauth_token' })

test('only a claude-code launch receives the resolved OAuth token', async () => {
  expect(
    await claudeOAuthTokenEnvironment({ name: 'claude', harness: 'claude-code' }, null, resolved),
  ).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: 'fake_claude_oauth_token' })
  expect(
    await claudeOAuthTokenEnvironment({ name: 'codex', harness: 'codex' }, null, resolved),
  ).toEqual({})
})

test('an absent Claude OAuth token preserves the harness interactive login', async () => {
  expect(
    await claudeOAuthTokenEnvironment(
      { name: 'claude', harness: 'claude-code' },
      null,
      async () => ({ state: 'absent' }),
    ),
  ).toEqual({})
})

test('Claude OAuth resolution carries its identity and project', async () => {
  const project = { name: 'alpha', settings: {}, recordId: 'project-a' }
  let observed: unknown
  await claudeOAuthTokenEnvironment(
    { name: 'claude', harness: 'claude-code' },
    project,
    async (identity, target) => {
      observed = { identity, target }
      return { state: 'resolved', value: 'fixture-token' }
    },
  )
  expect(observed).toEqual({ identity: CLAUDE_OAUTH_IDENTITY, target: project })
})

test('an unreadable Claude OAuth token refuses with its resolution remedy', async () => {
  const error = new HostedSecretError(
    'anthropic/oauth-token',
    'hosted-failure',
    new ConfigClientError('response', '/v1/config/credentials', 403),
  )
  await expect(
    claudeOAuthTokenEnvironment(
      { name: 'claude', harness: 'claude-code' },
      null,
      async () => {
        throw error
      },
      { sleep: async () => expect.unreachable() },
    ),
  ).rejects.toThrow('cleared by: restore hosted secret access, then retry')
})

test('Claude OAuth resolution uses the endpoint key transient retry policy', async () => {
  let attempts = 0
  const delays: number[] = []
  const environment = await claudeOAuthTokenEnvironment(
    { name: 'claude', harness: 'claude-code' },
    null,
    async () => {
      attempts += 1
      if (attempts === 1)
        throw new HostedSecretError(
          'anthropic/oauth-token',
          'hosted-failure',
          new Error('temporary'),
        )
      return { state: 'resolved', value: 'fake_claude_oauth_token' }
    },
    {
      sleep: async (delayMs) => {
        delays.push(delayMs)
      },
      random: () => 0.5,
    },
  )
  expect(environment).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: 'fake_claude_oauth_token' })
  expect(attempts).toBe(2)
  expect(delays).toEqual([2_000])
})
