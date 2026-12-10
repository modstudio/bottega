import { afterEach, describe, expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../shared/brand.ts'
import type { ConfigClient } from '../../shared/config-client.ts'
import type { ConfigValue, ConfigValueRecordReadClient } from '../../shared/config-store-read.ts'
import { ToolCallRefused } from '../../shared/tracker-list-scope.ts'
import {
  credentialRefusalText,
  credentials,
  failureDetail,
  MCP_PROTOCOL_VERSION,
  Mcp,
  type McpExchange,
  mcpClientOptions,
  trackerCredentialRefusal,
} from './mcp.ts'

const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

describe('tracker credential refusal', () => {
  const resolution = (
    statuses: Array<['url' | 'token', 'resolved' | 'missing' | 'blank']>,
    sessionMissing = false,
  ) => ({
    sessionMissing,
    paths: statuses.map(([type, status]) => ({
      path: `starship/mcp/${type}`,
      type,
      status,
    })),
  })

  test('names an absent URL and its config command', () => {
    expect(
      credentialRefusalText(
        'starship',
        resolution([
          ['url', 'missing'],
          ['token', 'resolved'],
        ]),
      ),
    ).toBe(
      `credentials for starship tracker do not resolve: starship/mcp/url did not resolve (set it with: ${PLATFORM_SLUG} config set starship/mcp/url --type url)`,
    )
  })

  test('names an absent token and its secret command', () => {
    expect(
      credentialRefusalText(
        'starship',
        resolution([
          ['url', 'resolved'],
          ['token', 'missing'],
        ]),
      ),
    ).toBe(
      `credentials for starship tracker do not resolve: starship/mcp/token did not resolve (set it with: ${PLATFORM_SLUG} config set starship/mcp/token --type token)`,
    )
  })

  test('names both absent config paths in URL then token order', () => {
    expect(
      credentialRefusalText(
        'starship',
        resolution([
          ['url', 'missing'],
          ['token', 'missing'],
        ]),
      ),
    ).toBe(
      `credentials for starship tracker do not resolve: starship/mcp/url did not resolve (set it with: ${PLATFORM_SLUG} config set starship/mcp/url --type url); starship/mcp/token did not resolve (set it with: ${PLATFORM_SLUG} config set starship/mcp/token --type token)`,
    )
  })

  test('distinguishes a stored blank token from an absent one', () => {
    expect(
      credentialRefusalText(
        'starship',
        resolution([
          ['url', 'resolved'],
          ['token', 'blank'],
        ]),
      ),
    ).toBe(
      `credentials for starship tracker do not resolve: starship/mcp/token is stored but blank (set it with: ${PLATFORM_SLUG} config set starship/mcp/token --type token)`,
    )
  })

  test('keeps the bare refusal when a second read finds both credentials', () => {
    expect(
      credentialRefusalText(
        'starship',
        resolution([
          ['url', 'resolved'],
          ['token', 'resolved'],
        ]),
      ),
    ).toBe('credentials for starship tracker do not resolve')
  })

  test('names the sign-in command when the record session is missing', () => {
    expect(credentialRefusalText('starship', resolution([], true))).toBe(
      `credentials for starship tracker do not resolve: record session is missing (sign in with: ${PLATFORM_SLUG} record sign-in)`,
    )
  })

  test('re-reads the failed credentials without exposing a value', async () => {
    const tokenRow: ConfigValue = {
      id: crypto.randomUUID(),
      path: 'starship/mcp/token',
      variable: 'STARSHIP_MCP_TOKEN',
      type: 'token',
      mode: 'default',
      environment: 'local',
      scope: 'space',
      projectId: null,
      reachSpaceIds: null,
      envelope: 'sealed:resolved-token-value',
      dekId: crypto.randomUUID(),
      hint: null,
      rowVersion: 1,
      updatedAt: new Date(0).toISOString(),
    }
    const refusal = await trackerCredentialRefusal('starship', {
      readToken: async () => 'session-token',
      hosted: () =>
        ({
          whoami: async () => ({
            user: { id: 'user-id' },
            activeSpaceId: 'space-id',
            personalSpaceId: null,
            memberships: [{ space_id: 'space-id', slug: 'team', permission: 'write' }],
          }),
        }) as ConfigClient,
      record: () =>
        ({
          list: async ({ path }: { path?: string }) => (path === tokenRow.path ? [tokenRow] : []),
          get: async () => tokenRow,
        }) as ConfigValueRecordReadClient,
      project: async () => ({
        id: null,
        spaceId: 'space-id',
        destinationSpaceId: 'space-id',
      }),
      opener: () => async () => 'resolved-token-value',
    })

    expect(refusal).toBe(
      `credentials for starship tracker do not resolve: starship/mcp/url did not resolve (set it with: ${PLATFORM_SLUG} config set starship/mcp/url --type url)`,
    )
    expect(refusal).not.toContain('resolved-token-value')
  })
})

describe('Mcp tool discovery', () => {
  test('resolves the four registered tracker credentials through one config-store setup', async () => {
    const names = ['stopal', 'starship', 'alephbeis', 'adanim']
    const listReads: Array<{
      filters: Parameters<ConfigValueRecordReadClient['list']>[0]
      destination: Parameters<ConfigValueRecordReadClient['list']>[1]
    }> = []
    const getReads: Array<{
      address: Parameters<ConfigValueRecordReadClient['get']>[0]
      destination: Parameters<ConfigValueRecordReadClient['get']>[1]
    }> = []
    const row = (path: string): ConfigValue => {
      const name = path.split('/')[0]!
      return {
        id: crypto.randomUUID(),
        path,
        variable: path.replaceAll('/', '_').toUpperCase(),
        type: path.endsWith('/url') ? 'url' : 'token',
        mode: 'default',
        environment: 'local',
        scope: 'space',
        projectId: null,
        reachSpaceIds: null,
        ...(path.endsWith('/url')
          ? { plainValue: `https://${name}.example.test/mcp` }
          : { envelope: `sealed:${name}-token` }),
        dekId: path.endsWith('/token') ? crypto.randomUUID() : null,
        hint: null,
        rowVersion: 1,
        updatedAt: new Date(0).toISOString(),
      }
    }
    const record = {
      list: async (
        filters: Parameters<ConfigValueRecordReadClient['list']>[0],
        destination: Parameters<ConfigValueRecordReadClient['list']>[1],
      ) => {
        listReads.push({ filters, destination })
        const { path } = filters
        if (!path || destination.destinationSpaceId !== 'space-id') return []
        const { envelope: _envelope, ...listed } = row(path)
        return [listed]
      },
      get: async (
        address: Parameters<ConfigValueRecordReadClient['get']>[0],
        destination: Parameters<ConfigValueRecordReadClient['get']>[1],
      ) => {
        getReads.push({ address, destination })
        const expected = {
          path: address.path,
          scope: 'space',
          projectId: null,
          mode: 'default',
          environment: 'local',
        }
        if (
          destination.destinationSpaceId !== 'space-id' ||
          Object.entries(expected).some(
            ([key, value]) => address[key as keyof typeof address] !== value,
          )
        )
          throw new Error('config value read used a bound or foreign-space address')
        return row(address.path)
      },
    } as ConfigValueRecordReadClient
    const hosted = {
      whoami: async () => ({
        user: { id: 'user-id' },
        activeSpaceId: 'space-id',
        personalSpaceId: null,
        memberships: [{ space_id: 'space-id', slug: 'team', permission: 'write' }],
      }),
    } as ConfigClient
    const dependencies = {
      readToken: async () => 'session-token',
      hosted: () => hosted,
      record: () => record,
      project: async () => ({
        id: null,
        spaceId: 'space-id',
        destinationSpaceId: 'space-id',
      }),
      opener:
        () =>
        async ({ row: selected }: { row: ConfigValue }) =>
          selected.envelope?.replace('sealed:', '') ?? '',
    }

    for (const name of names)
      await expect(credentials(name.toUpperCase(), dependencies)).resolves.toEqual({
        url: `https://${name}.example.test/mcp`,
        token: `${name}-token`,
      })
    const expectedPaths = names.flatMap((name) => [`${name}/mcp/url`, `${name}/mcp/token`])
    expect(listReads).toHaveLength(expectedPaths.length)
    expect(getReads).toHaveLength(expectedPaths.length)
    for (const path of expectedPaths) {
      expect(listReads).toContainEqual({
        filters: { path },
        destination: { destinationSpaceId: 'space-id' },
      })
      expect(getReads).toContainEqual({
        address: {
          path,
          scope: 'space',
          projectId: null,
          mode: 'default',
          environment: 'local',
        },
        destination: { destinationSpaceId: 'space-id' },
      })
    }
  })

  test('returns no tracker credentials without a signed-in record session', async () => {
    await expect(credentials('stopal', { readToken: async () => null })).resolves.toBeNull()
  })

  test('selects production auto negotiation and pins only modern evidence requests', () => {
    expect(mcpClientOptions()).toEqual({
      supportedProtocolVersions: [MCP_PROTOCOL_VERSION],
      versionNegotiation: { mode: 'auto' },
    })
    expect(mcpClientOptions('2025-11-25')).toEqual({
      supportedProtocolVersions: ['2025-11-25'],
      versionNegotiation: { mode: 'legacy' },
    })
    expect(mcpClientOptions('2026-07-28')).toEqual({
      supportedProtocolVersions: ['2026-07-28'],
      versionNegotiation: { mode: { pin: '2026-07-28' } },
    })
  })

  test('keeps only a redacted failure first line', () => {
    const detail = failureDetail(
      new Error('server refused token-value\nAuthorization: Bearer token-value'),
      'token-value',
    )

    expect(detail).toBe('server refused [redacted]')
    expect(detail).not.toContain('token-value')
    expect(detail).not.toContain('Authorization')
  })

  test('withholds secret-shaped failure details instead of partially redacting them', () => {
    expect(
      failureDetail(new Error('failure data: {"authorization":"Basic c2VjcmV0"}'), 'other'),
    ).toBe('[redacted]')
    expect(failureDetail(new Error('proxy-authorization: fixture-value'), 'other')).toBe(
      '[redacted]',
    )
    expect(failureDetail(new Error('Authorization: Basic c2VjcmV0'), 'other')).toBe('[redacted]')
    expect(failureDetail(new Error('server refused the requested protocol version'), 'other')).toBe(
      'server refused the requested protocol version',
    )
  })

  test('observes modern discovery and exposes its negotiated protocol version', async () => {
    const exchanges: McpExchange[] = []
    globalThis.fetch = (async (_input, init) => {
      const message = JSON.parse(String(init?.body)) as { id?: number; method: string }
      expect(message.method).toBe('server/discover')
      return Response.json({
        jsonrpc: '2.0',
        id: message.id,
        result: {
          resultType: 'complete',
          ttlMs: 0,
          cacheScope: 'private',
          supportedVersions: ['2026-07-28'],
          capabilities: {},
        },
      })
    }) as typeof fetch
    const client = new Mcp('https://fixture.invalid/mcp', 'fixture', 30_000, (event) =>
      exchanges.push(event),
    )

    await client.initialize()

    expect(client.negotiatedProtocolVersion()).toBe('2026-07-28')
    expect(exchanges.map((exchange) => exchange.method)).toEqual(['server/discover'])
    expect(exchanges[0]?.answeredProtocolVersion).toBeNull()
    await client.close()
  })

  test('falls back to legacy initialization when discovery returns 404', async () => {
    const exchanges: McpExchange[] = []
    const methods: string[] = []
    globalThis.fetch = (async (_input, init) => {
      const message = JSON.parse(String(init?.body)) as { id?: number; method: string }
      methods.push(message.method)
      if (message.method === 'server/discover') {
        return new Response('not found', { status: 404 })
      }
      if (message.method === 'notifications/initialized') return new Response(null)
      expect(message.method).toBe('initialize')
      return Response.json({
        jsonrpc: '2.0',
        id: message.id,
        result: {
          protocolVersion: '2025-11-25',
          capabilities: { tools: {} },
          serverInfo: { name: 'fixture', version: '1' },
        },
      })
    }) as typeof fetch
    const client = new Mcp('https://fixture.invalid/mcp', 'fixture', 30_000, (event) =>
      exchanges.push(event),
    )

    await client.initialize()

    expect(client.negotiatedProtocolVersion()).toBe('2025-11-25')
    expect(methods).toEqual(['server/discover', 'initialize', 'notifications/initialized'])
    expect(exchanges.map((exchange) => exchange.method)).toEqual([
      'server/discover',
      'initialize',
      'notifications/initialized',
    ])
    expect(exchanges[0]?.response.status).toBe(404)
    expect(exchanges[1]?.answeredProtocolVersion).toBe('2025-11-25')
    await client.close()
  })

  test('lists advertised tools without calling one', async () => {
    const methods: string[] = []
    globalThis.fetch = (async (_input, init) => {
      const message = JSON.parse(String(init?.body)) as { id?: number; method: string }
      methods.push(message.method)
      if (message.method === 'notifications/initialized') return new Response(null)
      const result =
        message.method === 'initialize'
          ? {
              protocolVersion: '2025-11-25',
              capabilities: { tools: {} },
              serverInfo: { name: 'fixture', version: '1' },
            }
          : {
              tools: [
                {
                  name: 'create-task-tool',
                  inputSchema: { type: 'object', properties: { status: {} } },
                },
              ],
            }
      return Response.json({ jsonrpc: '2.0', id: message.id, result })
    }) as typeof fetch
    const client = new Mcp(
      'https://fixture.invalid/mcp',
      'fixture',
      30_000,
      null,
      MCP_PROTOCOL_VERSION,
    )

    await client.initialize()
    expect(await client.listTools()).toEqual([
      {
        name: 'create-task-tool',
        inputSchema: { type: 'object', properties: { status: {} } },
      },
    ])
    expect(methods).toEqual(['initialize', 'notifications/initialized', 'tools/list'])
  })

  test('allows the evidence harness to override the requested protocol version', async () => {
    let requestedProtocolVersion: unknown
    globalThis.fetch = (async (_input, init) => {
      const message = JSON.parse(String(init?.body)) as {
        id?: number
        method: string
        params?: { protocolVersion?: unknown }
      }
      if (message.method === 'initialize')
        requestedProtocolVersion = message.params?.protocolVersion
      if (message.method === 'notifications/initialized') return new Response(null)
      return Response.json({
        jsonrpc: '2.0',
        id: message.id,
        result: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          serverInfo: { name: 'fixture', version: '1' },
        },
      })
    }) as typeof fetch
    const client = new Mcp('https://fixture.invalid/mcp', 'fixture', 30_000, null, '2025-06-18')

    await client.initialize()

    expect(requestedProtocolVersion).toBe('2025-06-18')
  })

  test('observes protocol and transport metadata without response content', async () => {
    const exchanges: McpExchange[] = []
    const authorizations: (string | null)[] = []
    globalThis.fetch = (async (_input, init) => {
      const message = JSON.parse(String(init?.body)) as { id?: number; method: string }
      authorizations.push(new Headers(init?.headers).get('authorization'))
      const headers = new Headers({
        'content-type': 'application/json',
        'mcp-protocol-version': '2025-06-18',
        'mcp-session-id': 'must-not-be-recorded',
      })
      const result =
        message.method === 'initialize'
          ? {
              protocolVersion: '2025-06-18',
              capabilities: { tools: {} },
              serverInfo: { name: 'fixture', version: '1' },
            }
          : { content: [{ type: 'text', text: '{"private":"response"}' }] }
      return Response.json({ jsonrpc: '2.0', id: message.id, result }, { headers })
    }) as typeof fetch
    const client = new Mcp(
      'https://fixture.invalid/mcp',
      'must-not-be-recorded',
      30_000,
      (event) => exchanges.push(event),
      '2025-06-18',
    )

    await client.initialize()
    await client.callTool('read-only', {})

    expect(exchanges[0]).toEqual({
      method: 'initialize',
      request: {
        accept: 'application/json, text/event-stream',
        contentType: 'application/json',
        mcpProtocolVersion: null,
        mcpSessionIdPresent: false,
      },
      response: {
        accept: null,
        contentType: 'application/json',
        mcpProtocolVersion: '2025-06-18',
        mcpSessionIdPresent: true,
        bodyFormat: 'json',
        status: 200,
      },
      answeredProtocolVersion: '2025-06-18',
    })
    expect(exchanges[1]?.request.mcpSessionIdPresent).toBe(true)
    expect(authorizations.at(-1)).toBe('Bearer must-not-be-recorded')
    expect(JSON.stringify(exchanges)).not.toContain('must-not-be-recorded')
    expect(JSON.stringify(exchanges)).not.toContain('private')
  })

  test('observes an unparseable successful response before reporting the parse failure', async () => {
    const exchanges: McpExchange[] = []
    globalThis.fetch = (async (_input, _init) =>
      new Response('must-not-be-recorded', {
        status: 200,
        headers: {
          'content-type': 'text/plain',
          'mcp-protocol-version': '2026-07-28',
          'mcp-session-id': 'must-not-be-recorded',
        },
      })) as typeof fetch
    const client = new Mcp(
      'https://fixture.invalid/mcp',
      'must-not-be-recorded',
      30_000,
      (event) => exchanges.push(event),
      MCP_PROTOCOL_VERSION,
    )

    let failure = ''
    try {
      await client.initialize()
    } catch (error) {
      failure = String(error)
    }

    expect(failure).toBe('McpError: unparseable response')
    expect(exchanges).toEqual([
      {
        method: 'initialize',
        request: {
          accept: 'application/json, text/event-stream',
          contentType: 'application/json',
          mcpProtocolVersion: null,
          mcpSessionIdPresent: false,
        },
        response: {
          accept: null,
          contentType: 'text/plain',
          mcpProtocolVersion: '2026-07-28',
          mcpSessionIdPresent: true,
          bodyFormat: 'unknown',
          status: 200,
        },
        answeredProtocolVersion: null,
      },
    ])
    expect(failure).not.toContain('must-not-be-recorded')
    expect(JSON.stringify(exchanges)).not.toContain('must-not-be-recorded')
  })

  test('maps HTTP and protocol failures to condition-named McpError messages', async () => {
    globalThis.fetch = (async (_input, init) => {
      const message = JSON.parse(String(init?.body)) as { id?: number; method: string }
      if (message.method === 'initialize') {
        return Response.json({
          jsonrpc: '2.0',
          id: message.id,
          result: {
            protocolVersion: '2025-11-25',
            capabilities: { tools: {} },
            serverInfo: { name: 'fixture', version: '1' },
          },
        })
      }
      if (message.method === 'notifications/initialized') return new Response(null)
      if (message.method === 'tools/list') {
        return Response.json({
          jsonrpc: '2.0',
          id: message.id,
          error: { code: -32_601, message: 'fixture protocol failure' },
        })
      }
      return new Response('fixture transport failure', { status: 503 })
    }) as typeof fetch
    const client = new Mcp(
      'https://fixture.invalid/mcp',
      'fixture',
      30_000,
      null,
      MCP_PROTOCOL_VERSION,
    )

    await client.initialize()
    await expect(client.listTools()).rejects.toThrow(
      'tools/list: {"code":-32601,"message":"fixture protocol failure"}',
    )
    await expect(client.callTool('read-only', {})).rejects.toThrow(
      'HTTP 503: fixture transport failure',
    )
  })

  test('preserves a typed tool refusal without classifying a transport failure as one', async () => {
    let refuseTool = true
    globalThis.fetch = (async (_input, init) => {
      const message = JSON.parse(String(init?.body)) as { id?: number; method: string }
      if (message.method === 'initialize')
        return Response.json({
          jsonrpc: '2.0',
          id: message.id,
          result: {
            protocolVersion: '2025-11-25',
            capabilities: { tools: {} },
            serverInfo: { name: 'fixture', version: '1' },
          },
        })
      if (message.method === 'notifications/initialized') return new Response(null)
      if (refuseTool)
        return Response.json({
          jsonrpc: '2.0',
          id: message.id,
          result: { isError: true, content: [{ type: 'text', text: 'too large' }] },
        })
      return new Response('fixture transport failure', { status: 503 })
    }) as typeof fetch
    const client = new Mcp(
      'https://fixture.invalid/mcp',
      'fixture',
      30_000,
      null,
      MCP_PROTOCOL_VERSION,
    )
    await client.initialize()

    await expect(client.callTool('task_list', {})).rejects.toBeInstanceOf(ToolCallRefused)
    refuseTool = false
    try {
      await client.callTool('task_list', {})
      throw new Error('expected transport failure')
    } catch (error) {
      expect(error).not.toBeInstanceOf(ToolCallRefused)
      expect(error).toBeInstanceOf(Error)
    }
  })

  test('closes the standalone response stream and terminates the session', async () => {
    let openStreams = 0
    let terminatedSessions = 0
    let markStreamStarted: () => void = () => {}
    const streamStarted = new Promise<void>((resolve) => {
      markStreamStarted = resolve
    })
    globalThis.fetch = (async (_input, init) => {
      if (init?.method === 'GET') {
        openStreams++
        const signal = init.signal
        return new Response(
          new ReadableStream({
            start(controller) {
              signal?.addEventListener(
                'abort',
                () => {
                  openStreams--
                  controller.error(signal.reason)
                },
                { once: true },
              )
              markStreamStarted()
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        )
      }
      if (init?.method === 'DELETE') {
        terminatedSessions++
        return new Response(null)
      }

      const message = JSON.parse(String(init?.body)) as { id?: number; method: string }
      if (message.method === 'notifications/initialized') return new Response(null, { status: 202 })
      const result =
        message.method === 'initialize'
          ? {
              protocolVersion: '2025-11-25',
              capabilities: { tools: {} },
              serverInfo: { name: 'fixture', version: '1' },
            }
          : { content: [{ type: 'text', text: '{}' }] }
      return Response.json(
        { jsonrpc: '2.0', id: message.id, result },
        message.method === 'initialize'
          ? { headers: { 'mcp-session-id': 'fixture-session' } }
          : undefined,
      )
    }) as typeof fetch
    const client = new Mcp(
      'https://fixture.invalid/mcp',
      'fixture',
      30_000,
      null,
      MCP_PROTOCOL_VERSION,
    )

    await client.initialize()
    await streamStarted
    await client.callTool('read-only', {})
    expect(openStreams).toBe(1)

    await client.close()

    expect(openStreams).toBe(0)
    expect(terminatedSessions).toBe(1)
  })

  test('keeps the standalone response stream open past the request timeout until close', async () => {
    let openStreams = 0
    let markStreamStarted: () => void = () => {}
    const streamStarted = new Promise<void>((resolve) => {
      markStreamStarted = resolve
    })
    globalThis.fetch = (async (_input, init) => {
      if (init?.method === 'GET') {
        openStreams++
        const signal = init.signal
        return new Response(
          new ReadableStream({
            start(controller) {
              signal?.addEventListener(
                'abort',
                () => {
                  openStreams--
                  controller.error(signal.reason)
                },
                { once: true },
              )
              markStreamStarted()
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        )
      }
      if (init?.method === 'DELETE') return new Response(null)

      const message = JSON.parse(String(init?.body)) as { id?: number; method: string }
      if (message.method === 'notifications/initialized') return new Response(null, { status: 202 })
      return Response.json(
        {
          jsonrpc: '2.0',
          id: message.id,
          result: {
            protocolVersion: '2025-11-25',
            capabilities: {},
            serverInfo: { name: 'fixture', version: '1' },
          },
        },
        { headers: { 'mcp-session-id': 'fixture-session' } },
      )
    }) as typeof fetch
    const client = new Mcp('https://fixture.invalid/mcp', 'fixture', 10, null, MCP_PROTOCOL_VERSION)

    await client.initialize()
    await streamStarted
    await Bun.sleep(30)

    expect(openStreams).toBe(1)
    await client.close()
    expect(openStreams).toBe(0)
  })

  test('closes the client without throwing when session termination fails', async () => {
    let openStreams = 0
    let markStreamStarted: () => void = () => {}
    const streamStarted = new Promise<void>((resolve) => {
      markStreamStarted = resolve
    })
    globalThis.fetch = (async (_input, init) => {
      if (init?.method === 'GET') {
        openStreams++
        const signal = init.signal
        return new Response(
          new ReadableStream({
            start(controller) {
              signal?.addEventListener(
                'abort',
                () => {
                  openStreams--
                  controller.error(signal.reason)
                },
                { once: true },
              )
              markStreamStarted()
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        )
      }
      if (init?.method === 'DELETE') return new Response('fixture failure', { status: 503 })

      const message = JSON.parse(String(init?.body)) as { id?: number; method: string }
      if (message.method === 'notifications/initialized') return new Response(null, { status: 202 })
      return Response.json(
        {
          jsonrpc: '2.0',
          id: message.id,
          result: {
            protocolVersion: '2025-11-25',
            capabilities: {},
            serverInfo: { name: 'fixture', version: '1' },
          },
        },
        { headers: { 'mcp-session-id': 'fixture-session' } },
      )
    }) as typeof fetch
    const client = new Mcp(
      'https://fixture.invalid/mcp',
      'fixture',
      30_000,
      null,
      MCP_PROTOCOL_VERSION,
    )

    await client.initialize()
    await streamStarted

    await expect(client.close()).resolves.toBeUndefined()
    expect(openStreams).toBe(0)
  })
})
