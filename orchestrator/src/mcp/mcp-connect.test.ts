import { expect, test } from 'bun:test'
import { Client, InMemoryTransport, SdkErrorCode, SdkHttpError } from '@modelcontextprotocol/client'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { createMcpConnectProxy, type McpConnectUpstream, mcpConnectCommand } from './mcp-connect.ts'

function upstream(overrides: Partial<McpConnectUpstream> = {}): McpConnectUpstream {
  return {
    capabilities: { tools: true, resources: true, unsupported: [] },
    listTools: async () => ({
      tools: [
        {
          name: 'read-status',
          inputSchema: { type: 'object' },
          annotations: { readOnlyHint: true },
        },
        { name: 'write-status', inputSchema: { type: 'object' } },
      ],
    }),
    callTool: async (name) => ({ content: [{ type: 'text', text: name }] }),
    listResources: async () => ({
      resources: [{ uri: 'fixture://docs', name: 'Fixture docs' }],
    }),
    listResourceTemplates: async () => ({
      resourceTemplates: [{ uriTemplate: 'fixture://docs/{slug}', name: 'Fixture template' }],
    }),
    readResource: async (uri) => ({
      contents: [{ uri, mimeType: 'text/plain', text: 'fixture resource' }],
    }),
    close: async () => {},
    ...overrides,
  }
}

test('unfiltered proxy relays tools, resource lists, templates and reads', async () => {
  const calls: string[] = []
  const proxy = await createMcpConnectProxy(
    upstream({
      callTool: async (name) => {
        calls.push(name)
        return { content: [{ type: 'text', text: name }] }
      },
    }),
  )
  const client = new Client({ name: 'connect-test', version: '1' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await proxy.server.connect(serverTransport)
  await client.connect(clientTransport)
  try {
    expect((await client.listTools()).tools.map(({ name }) => name)).toEqual([
      'read-status',
      'write-status',
    ])
    await client.callTool({ name: 'write-status', arguments: {} })
    expect(calls).toEqual(['write-status'])
    expect((await client.listResources()).resources).toEqual([
      { uri: 'fixture://docs', name: 'Fixture docs' },
    ])
    expect((await client.listResourceTemplates()).resourceTemplates).toEqual([
      { uriTemplate: 'fixture://docs/{slug}', name: 'Fixture template' },
    ])
    expect(await client.readResource({ uri: 'fixture://docs' })).toEqual({
      contents: [{ uri: 'fixture://docs', mimeType: 'text/plain', text: 'fixture resource' }],
    })
  } finally {
    await client.close()
    await proxy.close()
  }
})

test('reader policy filters tools without withholding resources', async () => {
  const proxy = await createMcpConnectProxy(upstream(), {
    policy: 'reader',
    facts: { server: 'fixture', projectServer: 'fixture', registeredTools: [] },
  })
  const client = new Client({ name: 'connect-reader-test', version: '1' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await proxy.server.connect(serverTransport)
  await client.connect(clientTransport)
  try {
    expect((await client.listTools()).tools.map(({ name }) => name)).toEqual(['read-status'])
    expect((await client.callTool({ name: 'write-status', arguments: {} })).isError).toBeTrue()
    expect((await client.listResources()).resources).toHaveLength(1)
  } finally {
    await client.close()
    await proxy.close()
  }
})

test('HTTP connect keeps the token out of argv and environment and rereads it in-process', async () => {
  const fakeValues = ['fixture-token-one', 'fixture-token-two', 'fixture-token-three']
  const reads: string[] = []
  const errors: string[] = []
  await mcpConnectCommand(
    'fixture',
    {},
    {
      resolveTarget: async () => ({
        kind: 'resolved',
        project: 'fixture',
        declaration: {
          name: 'fixture',
          kind: 'http',
          url: 'fixture/mcp/url',
          headers: { Authorization: { path: 'fixture/mcp/token', scheme: 'Bearer' } },
          sessions: 'project',
        },
        launch: {
          kind: 'http',
          url: 'https://fixture.test/mcp',
          headers: { Authorization: `Bearer ${fakeValues[0]}` },
        },
      }),
      readConfig: async (path) => {
        reads.push(path)
        return fakeValues[Math.min(reads.length - 1, fakeValues.length - 1)]
      },
      projectByName: () => ({ name: 'fixture', path: '/fixture', settings: {} }),
      environment: { PATH: '/bin', UNRELATED_TOKEN: 'not-inherited' },
      connect: async (launch, environment) => {
        expect(launch.args).toBeUndefined()
        expect(launch.env).toBeUndefined()
        expect(environment).toEqual({ PATH: '/bin' })
        expect(
          JSON.stringify({ launch: { ...launch, authProvider: undefined }, environment }),
        ).not.toContain(fakeValues[0])
        expect(await launch.authProvider?.token()).toBe(fakeValues[0])
        await launch.authProvider?.onUnauthorized?.({} as never)
        expect(await launch.authProvider?.token()).toBe(fakeValues[2])
        throw new Error('fixture connection stopped')
      },
      error: (line) => errors.push(line),
      setExitCode: () => {},
    },
  )
  expect(reads).toEqual(['fixture/mcp/token', 'fixture/mcp/token', 'fixture/mcp/token'])
  expect(errors).toEqual(['MCP connect for fixture could not start: fixture connection stopped'])
})

test('a rejected bearer names its config path without exposing the value', async () => {
  const errors: string[] = []
  await mcpConnectCommand(
    'fixture',
    {},
    {
      resolveTarget: async () => ({
        kind: 'resolved',
        project: 'fixture',
        declaration: {
          name: 'fixture',
          kind: 'http',
          url: 'fixture/mcp/url',
          headers: { Authorization: { path: 'fixture/mcp/token', scheme: 'Bearer' } },
          sessions: 'project',
        },
        launch: {
          kind: 'http',
          url: 'https://fixture.test/mcp',
          headers: { Authorization: 'Bearer fixture-rejected-value' },
        },
      }),
      readConfig: async () => 'fixture-rejected-value',
      projectByName: () => ({ name: 'fixture', path: '/fixture', settings: {} }),
      environment: {},
      connect: async () => {
        throw new SdkHttpError(
          SdkErrorCode.ClientHttpAuthentication,
          'Server returned 401 after re-authentication',
          { status: 401 },
        )
      },
      error: (line) => errors.push(line),
      setExitCode: () => {},
    },
  )
  expect(errors).toEqual([
    `MCP connect for fixture could not start: authorization from config fixture/mcp/token was rejected; run ${PLATFORM_SLUG} config set fixture/mcp/token`,
  ])
  expect(errors.join('\n')).not.toContain('fixture-rejected-value')
})

test('stdio connect passes resolved env only to the child launch and never argv', async () => {
  const errors: string[] = []
  await mcpConnectCommand(
    'tracker',
    {},
    {
      resolveTarget: async () => ({
        kind: 'resolved',
        project: 'fixture',
        declaration: {
          name: 'tracker',
          kind: 'stdio',
          command: 'tracker-mcp',
          args: ['--stdio'],
          env: { TRACKER_TOKEN: { path: 'fixture/tracker/token' } },
          headers: {},
          sessions: 'project',
        },
        launch: {
          kind: 'stdio',
          command: 'tracker-mcp',
          args: ['--stdio'],
          env: { TRACKER_TOKEN: 'fixture-child-value' },
        },
      }),
      projectByName: () => ({ name: 'fixture', path: '/fixture', settings: {} }),
      environment: { PATH: '/bin', TRACKER_TOKEN: 'fixture-parent-value' },
      connect: async (launch, environment) => {
        expect(launch.args).toEqual(['--stdio'])
        expect(launch.args?.join(' ')).not.toContain('fixture-child-value')
        expect(launch.env).toEqual({ TRACKER_TOKEN: 'fixture-child-value' })
        expect(environment).toEqual({ PATH: '/bin' })
        throw new Error('fixture connection stopped')
      },
      error: (line) => errors.push(line),
      setExitCode: () => {},
    },
  )
  expect(errors).toEqual(['MCP connect for tracker could not start: fixture connection stopped'])
})
