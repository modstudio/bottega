import {
  Client,
  type ClientOptions,
  type FetchLike,
  LATEST_PROTOCOL_VERSION,
  ProtocolError,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client'
import { PLATFORM_SLUG } from '../../shared/brand.ts'
import type { McpServerDeclaration, McpServerResolution } from '../../shared/mcp-server-resolver.ts'
import { readRecordSessionTokenAsync } from '../../shared/record-session.ts'
import { containsSecretShaped } from '../../shared/secret-shaped.ts'
import { ToolCallRefused } from '../../shared/tracker-list-scope.ts'
import { hubMcpServerDeclaration, resolveHubMcpServer } from './mcp-server-runtime.ts'

class McpError extends Error {
  override name = 'McpError'
}

export const MCP_PROTOCOL_VERSION = LATEST_PROTOCOL_VERSION
const FIRST_MODERN_PROTOCOL_VERSION = '2026-07-28'

export function mcpClientOptions(requestProtocolVersion?: string): ClientOptions {
  if (requestProtocolVersion === undefined) {
    return {
      supportedProtocolVersions: [MCP_PROTOCOL_VERSION],
      versionNegotiation: { mode: 'auto' },
    }
  }
  if (requestProtocolVersion >= FIRST_MODERN_PROTOCOL_VERSION) {
    return {
      supportedProtocolVersions: [requestProtocolVersion],
      versionNegotiation: { mode: { pin: requestProtocolVersion } },
    }
  }
  return {
    supportedProtocolVersions: [requestProtocolVersion],
    versionNegotiation: { mode: 'legacy' },
  }
}

export function failureDetail(error: unknown, token: string): string {
  const firstLine =
    (error instanceof Error ? error.message : String(error)).split(/\r?\n/, 1)[0] ?? ''
  const withoutToken = token ? firstLine.replaceAll(token, '[redacted]') : firstLine
  return containsSecretShaped(withoutToken) || namesAuthBearingHeader(withoutToken)
    ? '[redacted]'
    : withoutToken
}

function namesAuthBearingHeader(text: string): boolean {
  return /(?:^|[^\w-])["']?(?:authorization|proxy-authorization|cookie|set-cookie|[\w-]*(?:token|secret|api-key))["']?\s*[:=]/i.test(
    text,
  )
}

type McpTransportHeaders = {
  accept: string | null
  contentType: string | null
  mcpProtocolVersion: string | null
  mcpSessionIdPresent: boolean
}

export type McpExchange = {
  method: string
  request: McpTransportHeaders
  response: McpTransportHeaders & {
    bodyFormat: 'empty' | 'json' | 'sse' | 'unknown'
    status: number
  }
  /** Present only on the initialize exchange. */
  answeredProtocolVersion: string | null
}

export type McpTool = {
  name: string
  inputSchema: {
    properties?: Record<string, unknown>
    [key: string]: unknown
  }
}

export class Mcp {
  private client: Client
  private transport: StreamableHTTPClientTransport
  private timeoutMs: number
  private observe: ((exchange: McpExchange) => void) | null
  private token: string

  constructor(
    url: string,
    token: string,
    timeoutMs = 30_000,
    observe: ((exchange: McpExchange) => void) | null = null,
    requestProtocolVersion?: string,
  ) {
    this.timeoutMs = timeoutMs
    this.observe = observe
    this.token = token
    this.client = new Client(
      { name: 'hub', version: '0.1' },
      mcpClientOptions(requestProtocolVersion),
    )
    this.transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
      fetch: this.observedFetch,
    })
  }

  async initialize() {
    try {
      await this.client.connect(this.transport, { timeout: this.timeoutMs })
    } catch (error) {
      throw mappedFailure('initialize', error)
    }
  }

  negotiatedProtocolVersion(): string | null {
    return this.client.getNegotiatedProtocolVersion() ?? null
  }

  failureDetail(error: unknown): string {
    return failureDetail(error, this.token)
  }

  async listTools(): Promise<McpTool[]> {
    try {
      const result = await this.client.listTools({}, { timeout: this.timeoutMs })
      return result.tools as McpTool[]
    } catch (error) {
      throw mappedFailure('tools/list', error)
    }
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    try {
      const result = await this.client.callTool(
        { name, arguments: args },
        { timeout: this.timeoutMs },
      )
      if (result.isError)
        throw new ToolCallRefused(
          `${name} returned an error: ${JSON.stringify(result).slice(0, 200)}`,
          result.structuredContent,
          result.content.flatMap((item) => (item.type === 'text' ? [item.text] : [])).join('; '),
        )
      if (result.structuredContent) return result.structuredContent
      for (const item of result.content) {
        if (item.type === 'text') {
          try {
            return JSON.parse(item.text)
          } catch {
            return { text: item.text }
          }
        }
      }
      return result
    } catch (error) {
      throw mappedFailure(name, error)
    }
  }

  async close(): Promise<void> {
    try {
      await this.transport.terminateSession()
    } catch {
      // Session termination is best-effort; client.close still must stop the
      // standalone response stream and release the transport.
    } finally {
      await this.client.close()
    }
  }

  private observedFetch: FetchLike = async (input, init) => {
    const requestHeaders = requestHeadersFor(input, init)
    const message = requestMessage(init?.body)
    const requestSignal = init?.signal
    const signal =
      init?.method === 'GET'
        ? requestSignal
        : requestSignal
          ? AbortSignal.any([requestSignal, AbortSignal.timeout(this.timeoutMs)])
          : AbortSignal.timeout(this.timeoutMs)
    const response = await globalThis.fetch(input, { ...init, signal })
    if (!message) return response

    const raw = await response.clone().text()
    const parsed = parseResponse(raw)
    this.observe?.({
      method: typeof message.method === 'string' ? message.method : '(unknown)',
      request: transportHeaders(requestHeaders),
      response: {
        ...transportHeaders(response.headers),
        bodyFormat: responseBodyFormat(raw, response.headers.get('content-type')),
        status: response.status,
      },
      answeredProtocolVersion:
        message.method === 'initialize' ? initializeProtocolVersion(parsed) : null,
    })
    if (message.method === 'server/discover') return response
    if (!response.ok) throw new McpError(`HTTP ${response.status}: ${raw.slice(0, 200)}`)
    if (raw && responseBodyFormat(raw, response.headers.get('content-type')) === 'unknown') {
      throw new McpError('unparseable response')
    }
    return response
  }
}

function mappedFailure(condition: string, error: unknown): McpError | ToolCallRefused {
  if (error instanceof ToolCallRefused) return error
  if (error instanceof McpError) return error
  if (error instanceof ProtocolError) {
    const detail: Record<string, unknown> = { code: error.code, message: error.message }
    if (error.data !== undefined) detail.data = error.data
    return new McpError(`${condition}: ${JSON.stringify(detail)}`)
  }
  return new McpError(`${condition}: ${error instanceof Error ? error.message : String(error)}`)
}

function requestHeadersFor(input: string | URL | Request, init?: RequestInit): Headers {
  const headers = new Headers(input instanceof Request ? input.headers : undefined)
  new Headers(init?.headers).forEach((value, key) => {
    headers.set(key, value)
  })
  return headers
}

function requestMessage(body: BodyInit | null | undefined): Record<string, unknown> | null {
  if (typeof body !== 'string') return null
  try {
    const parsed = JSON.parse(body)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

function parseResponse(raw: string): Record<string, unknown> {
  if (!raw) return {}
  try {
    return JSON.parse(raw) as Record<string, unknown>
  } catch {
    for (const line of raw.split('\n')) {
      if (!line.startsWith('data:')) continue
      try {
        return JSON.parse(line.slice(5).trim()) as Record<string, unknown>
      } catch {
        /* next */
      }
    }
    return {}
  }
}

function transportHeaders(headers: Headers): McpTransportHeaders {
  return {
    accept: headers.get('accept'),
    contentType: headers.get('content-type'),
    mcpProtocolVersion: headers.get('mcp-protocol-version'),
    mcpSessionIdPresent: headers.has('mcp-session-id'),
  }
}

function responseBodyFormat(
  raw: string,
  contentType: string | null,
): McpExchange['response']['bodyFormat'] {
  if (!raw) return 'empty'
  if (contentType?.toLowerCase().includes('text/event-stream') || /^data:/m.test(raw)) return 'sse'
  try {
    JSON.parse(raw)
    return 'json'
  } catch {
    return 'unknown'
  }
}

function initializeProtocolVersion(message: Record<string, unknown>): string | null {
  const result = message.result
  if (!result || typeof result !== 'object') return null
  const version = (result as { protocolVersion?: unknown }).protocolVersion
  return typeof version === 'string' ? version : null
}

/**
 * Credentials, resolved from the signed-in config store at use time.
 *
 * Never cached at import and never written to hub.db: the settings UI shows
 * whether a token resolves, never the token.
 */
type CredentialDependencies = {
  readToken?: () => Promise<string | null>
  resolveServer?: (server: string) => Promise<McpServerResolution>
  declaration?: (server: string) => McpServerDeclaration | null
}

type CredentialPathResolution = {
  path: string
  type: 'url' | 'token'
  status: 'resolved' | 'missing'
  value?: string
}

type CredentialResolution = {
  sessionMissing: boolean
  paths: CredentialPathResolution[]
}

export function trackerCredentialPaths(
  name: string,
): readonly [{ path: string; type: 'url' }, { path: string; type: 'token' }] {
  const project = name.toLowerCase()
  return [
    { path: `${project}/mcp/url`, type: 'url' },
    { path: `${project}/mcp/token`, type: 'token' },
  ]
}

async function resolveTrackerCredentials(
  name: string,
  dependencies: CredentialDependencies,
): Promise<CredentialResolution> {
  const sessionToken = await (dependencies.readToken ?? readRecordSessionTokenAsync)()
  if (!sessionToken)
    return {
      sessionMissing: true,
      paths: trackerCredentialPaths(name).map((path) => ({ ...path, status: 'missing' })),
    }
  const server = name.toLowerCase()
  const declaration = (dependencies.declaration ?? hubMcpServerDeclaration)(server)
  const resolution = await (
    dependencies.resolveServer ??
    ((selected: string) => resolveHubMcpServer(selected, { readToken: async () => sessionToken }))
  )(server)
  if (!declaration || declaration.kind !== 'http') return { sessionMissing: false, paths: [] }
  const bearer = Object.entries(declaration.headers).find(
    ([header, reference]) =>
      header.toLowerCase() === 'authorization' && reference.scheme === 'Bearer',
  )
  const paths: CredentialPathResolution[] = [
    { path: declaration.url, type: 'url', status: 'resolved' },
    ...(bearer
      ? [{ path: bearer[1].path, type: 'token' as const, status: 'resolved' as const }]
      : []),
  ]
  if (resolution.kind === 'refused')
    return {
      sessionMissing: false,
      paths: paths.map((path) =>
        path.path === resolution.path ? { ...path, status: 'missing' } : path,
      ),
    }
  if (resolution.launch.kind !== 'http') return { sessionMissing: false, paths: [] }
  const launch = resolution.launch
  const auth = launch.auth
  const authorization = auth ? launch.headers[auth.header] : undefined
  return {
    sessionMissing: false,
    paths: paths.map((path) =>
      path.type === 'url'
        ? { ...path, value: launch.url }
        : {
            ...path,
            path: auth?.path ?? path.path,
            ...(authorization ? { value: authorization.slice('Bearer '.length) } : {}),
          },
    ),
  }
}

export async function credentials(
  name: string,
  dependencies: CredentialDependencies = {},
): Promise<{ url: string; token: string } | null> {
  const resolution = await resolveTrackerCredentials(name, dependencies)
  if (resolution.sessionMissing || resolution.paths.some((path) => path.status !== 'resolved'))
    return null
  const url = resolution.paths.find((path) => path.type === 'url')?.value
  const token = resolution.paths.find((path) => path.type === 'token')?.value
  return url && token ? { url, token } : null
}

export function credentialRefusalText(
  projectName: string,
  resolution: Pick<CredentialResolution, 'sessionMissing' | 'paths'>,
): string {
  const prefix = `credentials for ${projectName} tracker do not resolve`
  if (resolution.sessionMissing)
    return `${prefix}: record session is missing (sign in with: ${PLATFORM_SLUG} record sign-in)`
  const parts: string[] = []
  for (const path of resolution.paths) {
    if (path.status === 'resolved') continue
    parts.push(
      `${path.path} did not resolve (set it with: ${PLATFORM_SLUG} config set ${path.path} --type ${path.type})`,
    )
  }
  return parts.length === 0 ? prefix : `${prefix}: ${parts.join('; ')}`
}

export async function trackerCredentialRefusal(
  projectName: string,
  dependencies: CredentialDependencies = {},
): Promise<string> {
  return credentialRefusalText(
    projectName,
    await resolveTrackerCredentials(projectName, dependencies),
  )
}
