// concern: config-store-provider-check
/** Pure provider-check declarations and their bounded HTTP adapter. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'

export type ConfigCheckResult = {
  path: string
  status: 'ok' | 'refused' | 'unchecked'
  reason?: string
}

export const NO_DECLARED_CONFIG_CHECK_REASON = 'no check is declared'

export const missingConfigCheckSiblingReason = (path: string) =>
  `same-address sibling ${path} is missing`

export type ConfigCheckTransport = (url: string, init: RequestInit) => Promise<Response>

type CredentialPlacement =
  | { kind: 'bearer' }
  | { kind: 'header'; name: string; prefix: string }
  | { kind: 'basic-user' }

type ConfigCheckRequest = {
  method: 'GET' | 'POST'
  credential: CredentialPlacement
  headers?: Readonly<Record<string, string>>
  body?: string
  refusedStatuses: readonly number[]
}

export type ConfigCheckDeclaration = ConfigCheckRequest &
  ({ url: string } | { siblingPath: string; suffix: string; allowLoopbackHttp?: boolean })

const DEFAULT_REFUSED = [401, 403] as const
const CONFIG_CHECK_AGENT = `${PLATFORM_SLUG}-config-check`
const bearerGet = (url: string): ConfigCheckDeclaration => ({
  url,
  method: 'GET',
  credential: { kind: 'bearer' },
  refusedStatuses: DEFAULT_REFUSED,
})

const FIXED_DECLARATIONS: Readonly<Record<string, ConfigCheckDeclaration>> = {
  'github/token': bearerGet('https://api.github.com/user'),
  'hetzner/token': bearerGet('https://api.hetzner.cloud/v1/servers?per_page=1'),
  'openrouter/api-key': bearerGet('https://openrouter.ai/api/v1/key'),
  'openai/api-key': bearerGet('https://api.openai.com/v1/models'),
  'groq/api-key': bearerGet('https://api.groq.com/openai/v1/models'),
  'cloudflare/token': {
    ...bearerGet('https://api.cloudflare.com/client/v4/user/tokens/verify'),
    refusedStatuses: [400, 401, 403],
  },
  'vercel/api-key': bearerGet('https://api.vercel.com/v2/user'),
  'baseten/api-key': {
    url: 'https://api.baseten.co/v1/models',
    method: 'GET',
    credential: { kind: 'header', name: 'authorization', prefix: 'Api-Key ' },
    refusedStatuses: DEFAULT_REFUSED,
  },
  'lambda/api-key': bearerGet('https://cloud.lambda.ai/api/v1/instances'),
  'betterstack/token': bearerGet('https://uptime.betterstack.com/api/v2/monitors?per_page=1'),
  'runpod/api-key': {
    url: 'https://api.runpod.io/graphql',
    method: 'POST',
    credential: { kind: 'bearer' },
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query: '{ myself { id } }' }),
    refusedStatuses: DEFAULT_REFUSED,
  },
  'stripe/secret/api-key': {
    url: 'https://api.stripe.com/v1/balance',
    method: 'GET',
    credential: { kind: 'basic-user' },
    refusedStatuses: [401],
  },
}

const siblingDeclaration = (
  path: string,
  siblingPath: string,
  suffix: string,
  method: 'GET' | 'POST' = 'GET',
): ConfigCheckDeclaration => ({
  siblingPath,
  suffix,
  method,
  credential: { kind: 'bearer' },
  ...(method === 'POST'
    ? {
        headers: {
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: CONFIG_CHECK_AGENT,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: CONFIG_CHECK_AGENT, version: '1' },
          },
        }),
      }
    : {}),
  refusedStatuses: DEFAULT_REFUSED,
  ...(path.endsWith('/local-mcp/token') ? { allowLoopbackHttp: true } : {}),
})

export function declaredConfigCheck(path: string): ConfigCheckDeclaration | null {
  const fixed = FIXED_DECLARATIONS[path]
  if (fixed) return fixed
  if (/^claude-code\/[^/]+\/token$/.test(path))
    return {
      ...bearerGet('https://api.anthropic.com/v1/models?limit=1'),
      headers: {
        'anthropic-version': '2023-06-01',
        'anthropic-beta': 'oauth-2025-04-20',
      },
    }
  if (path.endsWith('/youtrack/token'))
    return siblingDeclaration(
      path,
      `${path.slice(0, -'/token'.length)}/url`,
      'api/users/me?fields=id',
    )
  if (path.endsWith('/local-mcp/token'))
    return siblingDeclaration(path, `${path.slice(0, -'/token'.length)}/url`, '', 'POST')
  if (path.endsWith('/mcp/token'))
    return siblingDeclaration(path, `${path.slice(0, -'/token'.length)}/url`, '', 'POST')
  const segments = path.split('/')
  if (segments.length === 2 && segments[1] === 'api-key')
    return siblingDeclaration(path, `${segments[0]}/url`, 'models')
  return null
}

function credentialHeaders(placement: CredentialPlacement, value: string): Record<string, string> {
  if (placement.kind === 'bearer') return { authorization: `Bearer ${value}` }
  if (placement.kind === 'header') return { [placement.name]: `${placement.prefix}${value}` }
  return { authorization: `Basic ${btoa(`${value}:`)}` }
}

function checkedUrl(declaration: ConfigCheckDeclaration, siblingUrl?: string): string | null {
  if ('url' in declaration) return declaration.url
  if (!siblingUrl) return null
  let base: URL
  try {
    base = new URL(siblingUrl)
  } catch {
    return null
  }
  const loopback = base.hostname === 'localhost' || base.hostname === '127.0.0.1'
  if (
    base.protocol !== 'https:' &&
    !(declaration.allowLoopbackHttp && base.protocol === 'http:' && loopback)
  )
    return null
  return declaration.suffix
    ? new URL(declaration.suffix, siblingUrl.replace(/\/?$/, '/')).toString()
    : base.toString()
}

function refusedConnection(error: unknown): boolean {
  const seen = new Set<unknown>()
  let current = error
  while (current && !seen.has(current)) {
    seen.add(current)
    if ((current as { code?: unknown }).code === 'ECONNREFUSED') return true
    current = (current as { cause?: unknown }).cause
  }
  return false
}

function loopbackUrl(url: string): boolean {
  const hostname = new URL(url).hostname
  return hostname === 'localhost' || hostname === '127.0.0.1'
}

export async function runDeclaredConfigCheck(input: {
  path: string
  value: string
  siblingUrl?: string
  transport: ConfigCheckTransport
}): Promise<ConfigCheckResult> {
  const declaration = declaredConfigCheck(input.path)
  if (!declaration)
    return { path: input.path, status: 'unchecked', reason: NO_DECLARED_CONFIG_CHECK_REASON }
  const url = checkedUrl(declaration, input.siblingUrl)
  if (!url) {
    if ('siblingPath' in declaration && !input.siblingUrl)
      return { path: input.path, status: 'unchecked', reason: 'sibling url is missing' }
    return { path: input.path, status: 'unchecked', reason: 'sibling url is not allowed' }
  }
  try {
    const response = await input.transport(url, {
      method: declaration.method,
      headers: {
        'user-agent': CONFIG_CHECK_AGENT,
        ...declaration.headers,
        ...credentialHeaders(declaration.credential, input.value),
      },
      body: declaration.body,
      signal: AbortSignal.timeout(10_000),
    })
    if (response.ok) return { path: input.path, status: 'ok' }
    if (declaration.refusedStatuses.includes(response.status))
      return { path: input.path, status: 'refused', reason: `HTTP ${response.status}` }
    return { path: input.path, status: 'unchecked', reason: `HTTP ${response.status}` }
  } catch (error) {
    if (loopbackUrl(url) && refusedConnection(error))
      return { path: input.path, status: 'unchecked', reason: 'not running on this machine' }
    const name = error instanceof Error && error.name ? error.name : 'request error'
    return { path: input.path, status: 'unchecked', reason: `provider check failed: ${name}` }
  }
}
