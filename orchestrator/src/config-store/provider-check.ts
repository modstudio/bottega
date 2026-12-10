// concern: config-store-provider-check
/** Pure provider-check declarations and their bounded HTTP adapter. */

export type ConfigCheckResult = {
  path: string
  status: 'ok' | 'refused' | 'unchecked'
  reason?: string
}

export type ConfigCheckTransport = (url: string, init: RequestInit) => Promise<Response>

export type ConfigCheckDeclaration =
  | { url: string; authorization: true }
  | { siblingPath: string; authorization: true }

const openAiCompatiblePath = (path: string) => {
  const segments = path.split('/')
  return segments.length === 2 && segments[1] === 'api-key'
}

export function declaredConfigCheck(path: string): ConfigCheckDeclaration | null {
  if (path === 'github/token') return { url: 'https://api.github.com/user', authorization: true }
  if (path === 'hetzner/token')
    return { url: 'https://api.hetzner.cloud/v1/servers?per_page=1', authorization: true }
  if (path === 'openrouter/api-key')
    return { url: 'https://openrouter.ai/api/v1/key', authorization: true }
  if (openAiCompatiblePath(path))
    return { siblingPath: `${path.split('/')[0]}/url`, authorization: true }
  return null
}

export async function runDeclaredConfigCheck(input: {
  path: string
  value: string
  siblingUrl?: string
  transport: ConfigCheckTransport
}): Promise<ConfigCheckResult> {
  const declaration = declaredConfigCheck(input.path)
  if (!declaration)
    return {
      path: input.path,
      status: 'unchecked',
      reason: 'no check is declared',
    }
  if ('siblingPath' in declaration && !input.siblingUrl)
    return { path: input.path, status: 'unchecked', reason: 'sibling url is missing' }
  try {
    const url =
      'url' in declaration
        ? declaration.url
        : new URL('models', input.siblingUrl!.replace(/\/?$/, '/')).toString()
    if ('siblingPath' in declaration && new URL(url).protocol !== 'https:')
      return { path: input.path, status: 'unchecked', reason: 'sibling url must use https' }
    const response = await input.transport(url, {
      method: 'GET',
      headers: declaration.authorization ? { authorization: `Bearer ${input.value}` } : undefined,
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
