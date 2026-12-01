// concern: doctor
/** Knows local agent auth probes. Must not know routing, dispatch, or run outcomes. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { readEnvValuesWithHosted } from '../../../shared/env-source.ts'
import { refusal, renderRefusal } from '../../../shared/refusal.ts'
import { isForwardedChildEnvName } from '../sandbox/record-connection-env.ts'
import {
  CLAUDE_OAUTH_ENV_NAME,
  CLAUDE_OAUTH_SECRET_NAME,
  type ClaudeOAuthResolutionOptions,
  resolveClaudeOAuthTokenForHarness,
} from './claude-oauth-token.ts'

export type AgentAuthCapture = {
  exitCode: number | null
  stdout: string
  stderr: string
  timedOut: boolean
  error: string | null
}

export type AgentAuthResult = {
  status: 'signed-out' | 'ready' | 'unknown'
  detail: string
}

type AgentAuthStrategy = {
  command: readonly string[]
  prepare?(dependencies: AgentAuthCheckDependencies): Promise<AgentAuthPreparation>
  readStdout?(output: Uint8Array): string
  classify(capture: AgentAuthCapture): AgentAuthResult
}

type AuthSpawn = (
  argv: string[],
  options: { stdout: 'pipe'; stderr: 'pipe'; timeout: number; env?: Record<string, string> },
) => {
  exitCode: number | null
  stdout: Uint8Array
  stderr: Uint8Array
  exitedDueToTimeout?: boolean
}

type AgentAuthCheckDependencies = {
  spawn?: AuthSpawn
  resolveSecret?: typeof readEnvValuesWithHosted
  resolutionOptions?: ClaudeOAuthResolutionOptions
  environment?: NodeJS.ProcessEnv
}

type AgentAuthPreparation =
  | { ok: true; environment: Record<string, string> }
  | { ok: false; result: AgentAuthResult }

const STORED_LOGIN_DETAIL = 'stored login found; not verified with the server'
const CLAUDE_OAUTH_READY_DETAIL = 'accepted locally, not verified with the server'
const CLAUDE_OAUTH_ABSENT_DETAIL = renderRefusal(
  refusal('agent-auth.claude-oauth-token-absent', '', {
    kind: 'command',
    argv: [PLATFORM_SLUG, 'machine', 'config', 'secret', 'set', CLAUDE_OAUTH_SECRET_NAME],
  }),
).trimStart()
const AUTH_CHECK_TIMEOUT_MS = 3_000

const strategies: Readonly<Record<string, AgentAuthStrategy>> = {
  codex: {
    command: ['login', 'status'],
    classify: ({ exitCode }) => {
      if (exitCode === 0) return { status: 'ready', detail: STORED_LOGIN_DETAIL }
      if (exitCode === 1) return { status: 'signed-out', detail: 'not logged in' }
      return { status: 'unknown', detail: 'auth check returned an unrecognized exit code' }
    },
  },
  grok: {
    command: ['models'],
    readStdout: firstOutputLine,
    classify: ({ stdout }) => {
      const firstLine = stdout.split(/\r?\n/, 1)[0]?.trim() ?? ''
      if (firstLine === 'You are not authenticated.') {
        return { status: 'signed-out', detail: 'not authenticated' }
      }
      if (firstLine === 'You are logged in with grok.com.') {
        return { status: 'ready', detail: STORED_LOGIN_DETAIL }
      }
      return { status: 'unknown', detail: 'auth check output was not recognized' }
    },
  },
  'claude-code': {
    command: ['auth', 'status'],
    prepare: async (dependencies) => {
      try {
        const token = await resolveClaudeOAuthTokenForHarness(
          'claude-code',
          dependencies.resolveSecret,
          dependencies.resolutionOptions,
        )
        if (token === undefined)
          return {
            ok: false,
            result: {
              status: 'signed-out',
              detail: CLAUDE_OAUTH_ABSENT_DETAIL,
            },
          }
        return {
          ok: true,
          environment: {
            ...strippedChildEnvironment(dependencies.environment ?? process.env),
            [CLAUDE_OAUTH_ENV_NAME]: token,
          },
        }
      } catch (error) {
        return {
          ok: false,
          result: {
            status: 'unknown',
            detail: error instanceof Error ? error.message : String(error),
          },
        }
      }
    },
    readStdout: (output) => new TextDecoder().decode(output),
    classify: ({ exitCode, stdout }) => {
      if (exitCode === 1) return { status: 'signed-out', detail: 'not logged in' }
      const auth = claudeAuthFields(stdout)
      if (!auth) return { status: 'unknown', detail: 'auth check output was not recognized' }
      if (auth.authMethod !== 'oauth_token')
        return { status: 'signed-out', detail: 'OAuth token was not used' }
      if (exitCode === 0 && auth.loggedIn === true)
        return { status: 'ready', detail: CLAUDE_OAUTH_READY_DETAIL }
      return { status: 'unknown', detail: 'auth check returned an unrecognized result' }
    },
  },
}

function claudeAuthFields(output: string): { loggedIn?: boolean; authMethod?: string } | null {
  try {
    const value: unknown = JSON.parse(output)
    if (typeof value !== 'object' || value === null) return null
    const record = value as Record<string, unknown>
    return {
      ...(typeof record.loggedIn === 'boolean' ? { loggedIn: record.loggedIn } : {}),
      ...(typeof record.authMethod === 'string' ? { authMethod: record.authMethod } : {}),
    }
  } catch {
    return null
  }
}

export function classifyAgentAuth(agent: string, capture: AgentAuthCapture): AgentAuthResult {
  if (capture.timedOut) return { status: 'unknown', detail: 'auth check timed out' }
  if (capture.error) return { status: 'unknown', detail: 'auth check could not run' }
  return (
    strategies[agent]?.classify(capture) ?? {
      status: 'unknown',
      detail: 'no auth check is available',
    }
  )
}

const spawnAuth: AuthSpawn = (argv, options) => {
  const child = Bun.spawnSync(argv, options)
  return {
    exitCode: child.exitCode,
    stdout: child.stdout,
    stderr: child.stderr,
    exitedDueToTimeout: child.exitedDueToTimeout,
  }
}

export function runAgentAuthCheck(
  agent: string,
  bin: string,
  dependencies: AgentAuthCheckDependencies = {},
): Promise<AgentAuthResult | null> {
  const strategy = strategies[agent]
  if (!strategy) return Promise.resolve(null)
  return runAuthStrategy(agent, bin, strategy, dependencies)
}

async function runAuthStrategy(
  agent: string,
  bin: string,
  strategy: AgentAuthStrategy,
  dependencies: AgentAuthCheckDependencies,
): Promise<AgentAuthResult> {
  const preparation = await strategy.prepare?.(dependencies)
  if (preparation && !preparation.ok) return preparation.result
  let capture: AgentAuthCapture
  try {
    const options: Parameters<AuthSpawn>[1] = {
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: AUTH_CHECK_TIMEOUT_MS,
      ...(preparation ? { env: preparation.environment } : {}),
    }
    const child = (dependencies.spawn ?? spawnAuth)([bin, ...strategy.command], options)
    capture = {
      exitCode: child.exitCode,
      stdout: strategy.readStdout?.(child.stdout) ?? '',
      stderr: '',
      timedOut: child.exitedDueToTimeout === true,
      error: null,
    }
  } catch (error) {
    capture = {
      exitCode: null,
      stdout: '',
      stderr: '',
      timedOut: false,
      error: error instanceof Error ? error.message : String(error),
    }
  }
  return classifyAgentAuth(agent, capture)
}

function strippedChildEnvironment(environment: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(
    Object.entries(environment).filter(
      (entry): entry is [string, string] =>
        entry[1] !== undefined && isForwardedChildEnvName(entry[0]),
    ),
  )
}

function firstOutputLine(output: Uint8Array): string {
  const newline = output.indexOf(10)
  return new TextDecoder().decode(newline === -1 ? output : output.subarray(0, newline))
}

export async function doctorAgentStatus(
  agent: string,
  unavailable: string | null,
  bin: string,
  check: typeof runAgentAuthCheck = runAgentAuthCheck,
): Promise<{ status: 'absent' | 'signed-out' | 'ready' | 'unknown'; detail: string }> {
  if (unavailable) return { status: 'absent', detail: unavailable }
  return (await check(agent, bin)) ?? { status: 'ready', detail: '' }
}
