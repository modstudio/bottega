// concern: config-store-provider-check
/** Pure provider-check declarations and their bounded HTTP adapter. */

import { recordRequestHeaders } from '../../../shared/record-request-headers.ts'

export type ConfigCheckResult = {
  path: string
  status: 'ok' | 'refused' | 'unchecked'
  reason?: string
}

export type ConfigCheckTransport = (url: string, init: RequestInit) => Promise<Response>

const openAiCompatiblePath = (path: string) => {
  const segments = path.split('/')
  return segments.length === 2 && segments[1] === 'api-key'
}

export function declaredConfigCheck(
  path: string,
  siblingUrl?: string,
): { url: string; authorization: boolean } | null {
  if (path === 'github/token') return { url: 'https://api.github.com/user', authorization: true }
  if (path === 'hetzner/token')
    return { url: 'https://api.hetzner.cloud/v1/servers?per_page=1', authorization: true }
  if (path === 'openrouter/api-key')
    return { url: 'https://openrouter.ai/api/v1/key', authorization: true }
  if (openAiCompatiblePath(path) && siblingUrl)
    return {
      url: new URL('models', siblingUrl.replace(/\/?$/, '/')).toString(),
      authorization: true,
    }
  return null
}

export async function runDeclaredConfigCheck(input: {
  path: string
  value: string
  siblingUrl?: string
  transport: ConfigCheckTransport
}): Promise<ConfigCheckResult> {
  const declaration = declaredConfigCheck(input.path, input.siblingUrl)
  if (!declaration)
    return {
      path: input.path,
      status: 'unchecked',
      reason: openAiCompatiblePath(input.path) ? 'sibling url is missing' : 'no check is declared',
    }
  try {
    const response = await input.transport(declaration.url, {
      method: 'GET',
      headers: declaration.authorization
        ? recordRequestHeaders({ bearerToken: input.value })
        : undefined,
      signal: AbortSignal.timeout(10_000),
    })
    if (response.status === 401 || response.status === 403)
      return { path: input.path, status: 'refused', reason: `HTTP ${response.status}` }
    if (response.ok) return { path: input.path, status: 'ok' }
    return { path: input.path, status: 'unchecked', reason: `HTTP ${response.status}` }
  } catch (error) {
    return {
      path: input.path,
      status: 'unchecked',
      reason: error instanceof Error ? error.message : String(error),
    }
  }
}
