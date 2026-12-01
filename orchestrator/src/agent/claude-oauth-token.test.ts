import { expect, test } from 'bun:test'
import { ConfigClientError } from '../../../shared/config-client.ts'
import { HostedSecretError } from '../../../shared/hosted-secrets.ts'
import { CLAUDE_OAUTH_SECRET_NAME, claudeOAuthTokenEnvironment } from './claude-oauth-token.ts'

test('only a claude-code launch receives the resolved OAuth token', async () => {
  const resolve = async () => ({ [CLAUDE_OAUTH_SECRET_NAME]: 'fake_claude_oauth_token' })

  expect(
    await claudeOAuthTokenEnvironment({ name: 'claude', harness: 'claude-code' }, resolve),
  ).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: 'fake_claude_oauth_token' })
  expect(await claudeOAuthTokenEnvironment({ name: 'codex', harness: 'codex' }, resolve)).toEqual(
    {},
  )
  expect(await claudeOAuthTokenEnvironment({ name: 'goose', harness: 'goose' }, resolve)).toEqual(
    {},
  )
})

test('an absent Claude OAuth token preserves the harness interactive login', async () => {
  expect(
    await claudeOAuthTokenEnvironment({ name: 'claude', harness: 'claude-code' }, async () => ({
      [CLAUDE_OAUTH_SECRET_NAME]: undefined,
    })),
  ).toEqual({})
})

test('an unreadable Claude OAuth token refuses with its resolution remedy', async () => {
  let attempts = 0
  const error = new HostedSecretError(
    CLAUDE_OAUTH_SECRET_NAME,
    'hosted-failure',
    new ConfigClientError('response', '/v1/config/secrets/claude-oauth-token', 403),
  )

  await expect(
    claudeOAuthTokenEnvironment(
      { name: 'claude', harness: 'claude-code' },
      async () => {
        attempts += 1
        throw error
      },
      { sleep: async () => expect.unreachable() },
    ),
  ).rejects.toThrow('cleared by: restore hosted secret access, then retry')
  expect(attempts).toBe(1)
})

test('Claude OAuth resolution uses the endpoint key transient retry policy', async () => {
  let attempts = 0
  const delays: number[] = []
  const environment = await claudeOAuthTokenEnvironment(
    { name: 'claude', harness: 'claude-code' },
    async () => {
      attempts += 1
      if (attempts === 1)
        throw new HostedSecretError(
          CLAUDE_OAUTH_SECRET_NAME,
          'hosted-failure',
          new Error('temporary'),
        )
      return { [CLAUDE_OAUTH_SECRET_NAME]: 'fake_claude_oauth_token' }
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
