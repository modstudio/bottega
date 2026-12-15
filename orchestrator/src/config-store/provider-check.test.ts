import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { CALLER_HEADER_NAME } from '../../../shared/record-caller.ts'
import {
  RECORD_SPACE_HEADER_NAME,
  recordRequestCount,
} from '../../../shared/record-request-headers.ts'
import { declaredConfigCheck, runDeclaredConfigCheck } from './provider-check.ts'

type SeenRequest = { url: string; init: RequestInit }

async function checked(
  path: string,
  input: { status?: number; siblingUrl?: string; value?: string } = {},
) {
  const seen: SeenRequest[] = []
  const result = await runDeclaredConfigCheck({
    path,
    value: input.value ?? 'fixture-secret',
    siblingUrl: input.siblingUrl,
    transport: async (url, init) => {
      seen.push({ url, init })
      return new Response(null, { status: input.status ?? 200 })
    },
  })
  return { result, seen }
}

test('declares each fixed provider request and credential placement', async () => {
  const cases = [
    ['github/token', 'https://api.github.com/user', 'GET', 'Bearer fixture-secret'],
    [
      'hetzner/token',
      'https://api.hetzner.cloud/v1/servers?per_page=1',
      'GET',
      'Bearer fixture-secret',
    ],
    ['openrouter/api-key', 'https://openrouter.ai/api/v1/key', 'GET', 'Bearer fixture-secret'],
    ['openai/api-key', 'https://api.openai.com/v1/models', 'GET', 'Bearer fixture-secret'],
    ['groq/api-key', 'https://api.groq.com/openai/v1/models', 'GET', 'Bearer fixture-secret'],
    [
      'cloudflare/token',
      'https://api.cloudflare.com/client/v4/user/tokens/verify',
      'GET',
      'Bearer fixture-secret',
    ],
    ['vercel/api-key', 'https://api.vercel.com/v2/user', 'GET', 'Bearer fixture-secret'],
    ['baseten/api-key', 'https://api.baseten.co/v1/models', 'GET', 'Api-Key fixture-secret'],
    ['lambda/api-key', 'https://cloud.lambda.ai/api/v1/instances', 'GET', 'Bearer fixture-secret'],
    [
      'betterstack/token',
      'https://uptime.betterstack.com/api/v2/monitors?per_page=1',
      'GET',
      'Bearer fixture-secret',
    ],
    ['runpod/api-key', 'https://api.runpod.io/graphql', 'POST', 'Bearer fixture-secret'],
    [
      'stripe/secret/api-key',
      'https://api.stripe.com/v1/balance',
      'GET',
      `Basic ${btoa('fixture-secret:')}`,
    ],
  ] as const
  const requestCountBefore = recordRequestCount()
  for (const [path, url, method, authorization] of cases) {
    const { result, seen } = await checked(path)
    expect(result).toEqual({ path, status: 'ok' })
    expect(seen).toHaveLength(1)
    expect(seen[0]!.url).toBe(url)
    expect(seen[0]!.init.method).toBe(method)
    const headers = new Headers(seen[0]!.init.headers)
    expect(headers.get('authorization')).toBe(authorization)
    expect(headers.get('user-agent')).toBe(`${PLATFORM_SLUG}-config-check`)
    expect(headers.has(CALLER_HEADER_NAME)).toBeFalse()
    expect(headers.has(RECORD_SPACE_HEADER_NAME)).toBeFalse()
  }
  expect(recordRequestCount()).toBe(requestCountBefore)
})

test('declares Anthropic OAuth, RunPod, sibling YouTrack and MCP request details', async () => {
  const anthropic = await checked('claude-code/work/token')
  expect(new Headers(anthropic.seen[0]!.init.headers).get('anthropic-version')).toBe('2023-06-01')
  expect(new Headers(anthropic.seen[0]!.init.headers).get('anthropic-beta')).toBe(
    'oauth-2025-04-20',
  )

  const runpod = await checked('runpod/api-key')
  expect(runpod.seen[0]!.init.body).toBe(JSON.stringify({ query: '{ myself { id } }' }))

  const youtrack = await checked('fixture/youtrack/token', {
    siblingUrl: 'https://youtrack.example/base',
  })
  expect(youtrack.seen[0]!.url).toBe('https://youtrack.example/base/api/users/me?fields=id')

  const mcp = await checked('fixture/mcp/token', { siblingUrl: 'https://mcp.example/rpc' })
  expect(mcp.seen[0]!.url).toBe('https://mcp.example/rpc')
  expect(mcp.seen[0]!.init.method).toBe('POST')
  expect(new Headers(mcp.seen[0]!.init.headers).get('accept')).toBe(
    'application/json, text/event-stream',
  )
  expect(JSON.parse(String(mcp.seen[0]!.init.body))).toMatchObject({
    jsonrpc: '2.0',
    method: 'initialize',
  })
})

test('classifies only declared refusal statuses as refused', async () => {
  expect((await checked('cloudflare/token', { status: 400 })).result.status).toBe('refused')
  expect((await checked('stripe/secret/api-key', { status: 401 })).result.status).toBe('refused')
  expect((await checked('stripe/secret/api-key', { status: 403 })).result).toEqual({
    path: 'stripe/secret/api-key',
    status: 'unchecked',
    reason: 'HTTP 403',
  })
  for (const status of [429, 500])
    expect((await checked('github/token', { status })).result.status).toBe('unchecked')
})

test('allows only a local-mcp loopback HTTP sibling and never exposes a value in errors', async () => {
  expect(
    (
      await checked('fixture/local-mcp/token', {
        siblingUrl: 'http://127.0.0.1:3000/rpc',
      })
    ).result.status,
  ).toBe('ok')
  expect(
    (await checked('fixture/mcp/token', { siblingUrl: 'http://127.0.0.1:3000/rpc' })).result,
  ).toEqual({
    path: 'fixture/mcp/token',
    status: 'unchecked',
    reason: 'sibling url is not allowed',
  })
  const secret = 'fixture-secret-that-must-not-escape'
  const result = await runDeclaredConfigCheck({
    path: 'github/token',
    value: secret,
    transport: async () => {
      throw new Error(`request with ${secret} failed`)
    },
  })
  expect(result).toEqual({
    path: 'github/token',
    status: 'unchecked',
    reason: 'provider check failed: Error',
  })
  expect(JSON.stringify(result)).not.toContain(secret)
})

test('reports a refused local MCP loopback as not running', async () => {
  const result = await runDeclaredConfigCheck({
    path: 'fixture/local-mcp/token',
    value: 'named-fake-local-mcp-token',
    siblingUrl: 'http://localhost:8000/mcp/fixture',
    transport: async () => {
      throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } })
    },
  })
  expect(result).toEqual({
    path: 'fixture/local-mcp/token',
    status: 'unchecked',
    reason: 'not running on this machine',
  })
})

test('does not report a refused non-loopback MCP server as not running locally', async () => {
  const result = await runDeclaredConfigCheck({
    path: 'fixture/local-mcp/token',
    value: 'named-fake-local-mcp-token',
    siblingUrl: 'https://mcp.example.test/mcp/fixture',
    transport: async () => {
      throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } })
    },
  })
  expect(result).toEqual({
    path: 'fixture/local-mcp/token',
    status: 'unchecked',
    reason: 'provider check failed: TypeError',
  })
  expect(result.reason).not.toBe('not running on this machine')
})

test('keeps the OpenAI-compatible sibling fallback after explicit declarations', () => {
  expect(declaredConfigCheck('fixture/api-key')).toMatchObject({
    siblingPath: 'fixture/url',
    suffix: 'models',
  })
  expect(declaredConfigCheck('fixture/team/api-key')).toBeNull()
})
