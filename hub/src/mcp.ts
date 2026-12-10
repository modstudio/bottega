import {
  Client,
  type ClientOptions,
  type FetchLike,
  LATEST_PROTOCOL_VERSION,
  ProtocolError,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client'
import { hostedApiFetch } from '../../shared/bounded-fetch.ts'
import { type ConfigClient, configClient } from '../../shared/config-client.ts'
import {
  activeConfigProject,
  type ConfigProject,
  type ConfigValueOpener,
  type ConfigValueRecordReadClient,
  createConfigValueRecordReadClient,
  createHostedConfigValueOpener,
  openSelectedConfigValue,
  selectConfigValue,
} from '../../shared/config-store-read.ts'
import { resolveRecordApiUrl } from '../../shared/record-api-url.ts'
import { readRecordSessionTokenAsync } from '../../shared/record-session.ts'
import { containsSecretShaped } from '../../shared/secret-shaped.ts'
import { ToolCallRefused } from '../../shared/tracker-list-scope.ts'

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
 * Credentials, resolved from the configured environment sources at use time.
 *
 * Never cached at import and never written to hub.db: the settings UI shows
 * whether a token resolves, never the token.
 */
type CredentialDependencies = {
  readToken?: () => Promise<string | null>
  hosted?: () => ConfigClient
  record?: (token: string) => ConfigValueRecordReadClient
  project?: (client: ConfigClient) => Promise<ConfigProject>
  opener?: (client: ConfigClient) => ConfigValueOpener
}

export async function credentials(
  name: string,
  dependencies: CredentialDependencies = {},
): Promise<{ url: string; token: string } | null> {
  const sessionToken = await (dependencies.readToken ?? readRecordSessionTokenAsync)()
  if (!sessionToken) return null
  const hosted = (dependencies.hosted ?? configClient)()
  const record = dependencies.record
    ? dependencies.record(sessionToken)
    : createConfigValueRecordReadClient({
        baseUrl: resolveRecordApiUrl().replace(/\/$/, ''),
        token: sessionToken,
        transport: hostedApiFetch,
      })
  const project = await (dependencies.project ?? activeConfigProject)(hosted)
  let identity: Promise<{ userId: string; personalSpaceId: string | null }> | undefined
  const read = {
    record,
    identity: () =>
      (identity ??= hosted
        .whoami()
        .then((who) => ({ userId: who.user.id, personalSpaceId: who.personalSpaceId }))),
  }
  const projectName = name.toLowerCase()
  const [urlRow, tokenRow] = await Promise.all([
    selectConfigValue(read, `${projectName}/mcp/url`, project),
    selectConfigValue(read, `${projectName}/mcp/token`, project),
  ])
  const open = (dependencies.opener ?? createHostedConfigValueOpener)(hosted)
  const [url, token] = await Promise.all([
    openSelectedConfigValue(urlRow, open),
    openSelectedConfigValue(tokenRow, open),
  ])
  return url && token ? { url, token } : null
}
