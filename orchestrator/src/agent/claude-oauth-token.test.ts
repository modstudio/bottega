import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { ConfigClientError } from '../../../shared/config-client.ts'
import { HostedSecretError } from '../../../shared/hosted-secrets.ts'
import { setMachineValue } from '../../../shared/machine-config.ts'
import { claudeOAuthTokenEnvironment, claudeTokenChoice } from './claude-oauth-token.ts'

const resolved = async () => ({ state: 'resolved' as const, value: 'fake_claude_oauth_token' })

test('only a claude-code launch receives the resolved OAuth token', async () => {
  expect(
    await claudeOAuthTokenEnvironment({ name: 'claude', harness: 'claude-code' }, null, resolved, {
      tokenSetting: '',
    }),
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
      { tokenSetting: '' },
    ),
  ).toEqual({})
})

test('Claude OAuth resolution carries its identity and project', async () => {
  const project = { name: 'alpha', settings: {}, recordId: 'project-a' }
  let observed: unknown
  await claudeOAuthTokenEnvironment(
    { name: 'claude', harness: 'claude-code' },
    project,
    async (path, target) => {
      observed = { path, target }
      return { state: 'resolved', value: 'fixture-token' }
    },
    { tokenSetting: '' },
  )
  expect(observed).toEqual({ path: 'claude-code/oauth/token', target: project })
})

test('named Claude token choice is pure and resolves without a project', async () => {
  expect(claudeTokenChoice('personal')).toEqual({
    kind: 'named',
    name: 'personal',
    path: 'claude-code/personal/token',
  })
  expect(claudeTokenChoice('')).toEqual({ kind: 'project', path: 'claude-code/oauth/token' })
  let observed: unknown
  await claudeOAuthTokenEnvironment(
    { name: 'claude', harness: 'claude-code' },
    { name: 'alpha', settings: {}, recordId: 'project-a' },
    async (path, target) => {
      observed = { path, target }
      return { state: 'resolved', value: 'fixture-token' }
    },
    { tokenSetting: 'personal' },
  )
  expect(observed).toEqual({ path: 'claude-code/personal/token', target: null })
})

test('an absent named Claude token refuses instead of falling back to login', async () => {
  await expect(
    claudeOAuthTokenEnvironment(
      { name: 'claude', harness: 'claude-code' },
      null,
      async () => ({ state: 'absent' }),
      { tokenSetting: 'personal' },
    ),
  ).rejects.toThrow(
    `${PLATFORM_SLUG} config set claude-code/personal/token --account --reach all --type token`,
  )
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
      { sleep: async () => expect.unreachable(), tokenSetting: '' },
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
      tokenSetting: '',
    },
  )
  expect(environment).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: 'fake_claude_oauth_token' })
  expect(attempts).toBe(2)
  expect(delays).toEqual([2_000])
})

test('without an explicit setting the worker reads machine.claude_token and resolves it with no project', async () => {
  const reads: Array<[string, unknown]> = []
  setMachineValue('machine.claude_token', 'personal')
  try {
    expect(
      await claudeOAuthTokenEnvironment(
        { name: 'claude', harness: 'claude-code' },
        { name: 'demo' } as never,
        async (path, project) => {
          reads.push([path, project])
          return { state: 'resolved', value: 'fake_named_token' }
        },
      ),
    ).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: 'fake_named_token' })
    expect(reads).toEqual([['claude-code/personal/token', null]])
  } finally {
    setMachineValue('machine.claude_token', '')
  }
})

test('a token name that no config path can hold refuses with the setting remedy', () => {
  expect(() => claudeTokenChoice('oauth')).toThrow(
    'claude-code/oauth/token is the project token path',
  )
  for (const name of ['a--b', 'personal-', 'Personal'])
    expect(() => claudeTokenChoice(name)).toThrow(
      'lowercase letters and numbers joined by single hyphens',
    )
  expect(() => claudeTokenChoice('a'.repeat(33))).toThrow('longer than 32 characters')
})
