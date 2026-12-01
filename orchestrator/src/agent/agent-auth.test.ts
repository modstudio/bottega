import { describe, expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  type AgentAuthCapture,
  classifyAgentAuth,
  doctorAgentStatus,
  runAgentAuthCheck,
} from './agent-auth.ts'

const capture = (overrides: Partial<AgentAuthCapture> = {}): AgentAuthCapture => ({
  exitCode: 0,
  stdout: '',
  stderr: '',
  timedOut: false,
  error: null,
  ...overrides,
})

describe('agent auth classification', () => {
  test('codex uses login-status exit codes', () => {
    expect(classifyAgentAuth('codex', capture({ exitCode: 1 }))).toEqual({
      status: 'signed-out',
      detail: 'not logged in',
    })
    expect(classifyAgentAuth('codex', capture({ stdout: 'Logged in using ChatGPT\n' }))).toEqual({
      status: 'ready',
      detail: 'stored login found; not verified with the server',
    })
  })

  test('grok uses only the first stdout line', () => {
    expect(
      classifyAgentAuth(
        'grok',
        capture({
          stdout: 'You are not authenticated.\nsecret-looking later output',
        }),
      ),
    ).toEqual({ status: 'signed-out', detail: 'not authenticated' })
    expect(
      classifyAgentAuth(
        'grok',
        capture({
          stdout: 'You are logged in with grok.com.\nignored later output',
        }),
      ),
    ).toEqual({
      status: 'ready',
      detail: 'stored login found; not verified with the server',
    })
    expect(classifyAgentAuth('grok', capture({ stdout: 'A new vendor message\n' }))).toEqual({
      status: 'unknown',
      detail: 'auth check output was not recognized',
    })
  })

  test('timeouts and spawn errors are unknown', () => {
    expect(classifyAgentAuth('codex', capture({ timedOut: true }))).toEqual({
      status: 'unknown',
      detail: 'auth check timed out',
    })
    expect(classifyAgentAuth('codex', capture({ error: 'ENOENT' }))).toEqual({
      status: 'unknown',
      detail: 'auth check could not run',
    })
  })

  test('an agent without a strategy keeps the existing doctor status without spawning', async () => {
    const noSpawn = () => {
      throw new Error('must not spawn')
    }
    expect(await runAgentAuthCheck('agy', 'agy', { spawn: noSpawn })).toBeNull()
    expect(await doctorAgentStatus('agy', null, 'agy', runAgentAuthCheck)).toEqual({
      status: 'ready',
      detail: '',
    })
  })

  test('the runner uses the strategy command, a hard timeout, and only grok first-line output', async () => {
    const invocations: { argv: string[]; timeout: number; hasEnvironment: boolean }[] = []
    const fakeSpawn = (
      argv: string[],
      options: {
        stdout: 'pipe'
        stderr: 'pipe'
        timeout: number
        env?: Record<string, string>
      },
    ) => {
      invocations.push({
        argv,
        timeout: options.timeout,
        hasEnvironment: Object.hasOwn(options, 'env'),
      })
      return {
        exitCode: 0,
        stdout: new TextEncoder().encode('You are logged in with grok.com.\nprivate later output'),
        stderr: new Uint8Array(),
      }
    }
    expect(await runAgentAuthCheck('grok', 'grok-fixture', { spawn: fakeSpawn })).toEqual({
      status: 'ready',
      detail: 'stored login found; not verified with the server',
    })
    expect(await runAgentAuthCheck('codex', 'codex-fixture', { spawn: fakeSpawn })).toEqual({
      status: 'ready',
      detail: 'stored login found; not verified with the server',
    })
    expect(invocations).toEqual([
      { argv: ['grok-fixture', 'models'], timeout: 3_000, hasEnvironment: false },
      { argv: ['codex-fixture', 'login', 'status'], timeout: 3_000, hasEnvironment: false },
    ])
  })

  test('claude-code classifies only OAuth-token auth fields', () => {
    expect(
      classifyAgentAuth(
        'claude-code',
        capture({
          stdout: JSON.stringify({ loggedIn: true, authMethod: 'oauth_token' }),
        }),
      ),
    ).toEqual({
      status: 'ready',
      detail: 'accepted locally, not verified with the server',
    })
    expect(
      classifyAgentAuth(
        'claude-code',
        capture({ stdout: JSON.stringify({ loggedIn: true, authMethod: 'interactive' }) }),
      ),
    ).toEqual({ status: 'signed-out', detail: 'OAuth token was not used' })
    expect(classifyAgentAuth('claude-code', capture({ exitCode: 1 }))).toEqual({
      status: 'signed-out',
      detail: 'not logged in',
    })
    expect(classifyAgentAuth('claude-code', capture({ stdout: 'not-json' }))).toEqual({
      status: 'unknown',
      detail: 'auth check output was not recognized',
    })
    expect(
      classifyAgentAuth('claude-code', capture({ stdout: JSON.stringify({ loggedIn: true }) })),
    ).toEqual({
      status: 'unknown',
      detail: 'auth check returned an unrecognized result',
    })
    expect(classifyAgentAuth('claude-code', capture({ timedOut: true }))).toEqual({
      status: 'unknown',
      detail: 'auth check timed out',
    })
  })

  test('claude-code probe strips the parent environment and discards private output fields', async () => {
    const token = 'fake_claude_oauth_token'
    const privateValues = ['person@example.test', 'private-org', 'private-plan']
    const invocations: Array<{
      argv: string[]
      env: Record<string, string>
    }> = []
    const result = await runAgentAuthCheck('claude-code', 'claude-fixture', {
      environment: { PATH: '/fixture/bin', PARENT_ONLY_PRIVATE: 'must-not-leak' },
      resolveSecret: async () => ({ 'claude-oauth-token': token }),
      spawn: (argv, options) => {
        invocations.push({ argv, env: options.env! })
        return {
          exitCode: 0,
          stdout: new TextEncoder().encode(
            JSON.stringify({
              loggedIn: true,
              authMethod: 'oauth_token',
              email: privateValues[0],
              organization: privateValues[1],
              plan: privateValues[2],
            }),
          ),
          stderr: new Uint8Array(),
        }
      },
    })

    expect(result).toEqual({
      status: 'ready',
      detail: 'accepted locally, not verified with the server',
    })
    expect(invocations).toEqual([
      {
        argv: ['claude-fixture', 'auth', 'status'],
        env: { PATH: '/fixture/bin', CLAUDE_CODE_OAUTH_TOKEN: token },
      },
    ])
    const reported = JSON.stringify(result)
    for (const value of privateValues) expect(reported).not.toContain(value)
  })

  test('claude-code probe does not spawn without a stored token', async () => {
    let spawned = false
    const result = await runAgentAuthCheck('claude-code', 'claude-fixture', {
      resolveSecret: async () => ({ 'claude-oauth-token': undefined }),
      spawn: () => {
        spawned = true
        throw new Error('must not spawn')
      },
    })

    expect(result).toEqual({
      status: 'signed-out',
      detail: `refusal: agent-auth.claude-oauth-token-absent\ncleared by: ${PLATFORM_SLUG} machine config secret set claude-oauth-token`,
    })
    expect(spawned).toBe(false)
  })
})
