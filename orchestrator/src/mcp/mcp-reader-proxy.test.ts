import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client, InMemoryTransport, type Tool } from '@modelcontextprotocol/client'
import { Server } from '@modelcontextprotocol/server'
import { MCP_SERVER_NAME, PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { McpServerConfig } from './mcp-probe.ts'
import {
  createReaderMcpProxy,
  type ReaderMcpUpstream,
  readerMcpProxyCommand,
} from './mcp-reader-proxy.ts'
import {
  MCP_UPSTREAM_INHERITED_ENV,
  MCP_UPSTREAM_STORE_ENV,
  mcpUpstreamEnvironment,
} from './mcp-upstream-runtime.ts'

test('upstream environment contains only declared and allowlisted values', () => {
  const environment = {
    PATH: '/bin',
    HOME: '/reader',
    LANG: 'en_US.UTF-8',
    TMPDIR: '/tmp/reader',
    USER: 'reader',
    SHELL: '/bin/zsh',
    BOTTEGA_RUN_TOKEN: 'run-token-secret',
    SSH_AUTH_SOCK: '/tmp/agent.sock',
    OPENAI_API_KEY: 'harness-key',
  }
  expect(mcpUpstreamEnvironment(environment, { TRACKER_TOKEN: 'declared-secret' })).toEqual({
    PATH: '/bin',
    HOME: '/reader',
    LANG: 'en_US.UTF-8',
    TMPDIR: '/tmp/reader',
    USER: 'reader',
    SHELL: '/bin/zsh',
    TRACKER_TOKEN: 'declared-secret',
  })
  expect(MCP_UPSTREAM_INHERITED_ENV).toEqual(['PATH', 'HOME', 'LANG', 'TMPDIR', 'USER', 'SHELL'])
})

test('only the built-in upstream inherits the names that locate the operator store', () => {
  const environment = {
    PATH: '/bin',
    HOME: '/run/home',
    BOTTEGA_ORCHESTRATOR_DB: '/state/orchestrator/orchestrator.db',
    BOTTEGA_HUB_DB: '/state/hub/hub.db',
    BOTTEGA_STATE_HOME: '/state',
    XDG_STATE_HOME: '/xdg',
    BOTTEGA_RUN_TOKEN: 'run-token-secret',
  }
  // A `.mcp.json` entry brings its own values and keeps the narrow allowlist.
  expect(mcpUpstreamEnvironment(environment, undefined)).toEqual({
    PATH: '/bin',
    HOME: '/run/home',
  })
  // A worker HOME is run-scoped, so the platform's own server also inherits the
  // names that locate the operator's store instead of a fresh empty one.
  expect(mcpUpstreamEnvironment(environment, undefined, true)).toEqual({
    PATH: '/bin',
    HOME: '/run/home',
    BOTTEGA_ORCHESTRATOR_DB: '/state/orchestrator/orchestrator.db',
    BOTTEGA_HUB_DB: '/state/hub/hub.db',
    BOTTEGA_STATE_HOME: '/state',
    XDG_STATE_HOME: '/xdg',
  })
  // Only a set name is inherited; an unset one never appears.
  expect(mcpUpstreamEnvironment({ PATH: '/bin' }, undefined, true)).toEqual({ PATH: '/bin' })
  expect(MCP_UPSTREAM_STORE_ENV).toEqual([
    'BOTTEGA_ORCHESTRATOR_DB',
    'BOTTEGA_HUB_DB',
    'BOTTEGA_STATE_HOME',
    'XDG_STATE_HOME',
  ])
})

test('proxy exhausts listing pages, refuses guessed names, and forwards allowed calls unchanged', async () => {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = []
  const pages: Array<{ tools: Tool[]; nextCursor?: string }> = [
    {
      tools: [
        { name: 'annotated', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
        { name: 'write', inputSchema: { type: 'object' } },
      ],
      nextCursor: 'page-two',
    },
    { tools: [{ name: 'registered', inputSchema: { type: 'object' } }] },
  ]
  const returned = {
    content: [{ type: 'text' as const, text: 'same result' }],
    structuredContent: { same: true },
  }
  const upstream: ReaderMcpUpstream = {
    listTools: async (cursor) => pages[cursor ? 1 : 0]!,
    callTool: async (name, args) => {
      calls.push({ name, args })
      return returned
    },
    close: async () => {},
  }
  const proxy = await createReaderMcpProxy(upstream, {
    server: 'project',
    projectServer: 'project',
    registeredTools: ['registered'],
  })
  const client = new Client({ name: 'reader-proxy-test', version: '1' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await proxy.server.connect(serverTransport)
  await client.connect(clientTransport)
  try {
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual([
      'annotated',
      'registered',
    ])
    const refused = await client.callTool({ name: 'guessed-write', arguments: { unsafe: true } })
    expect(refused.isError).toBeTrue()
    expect(refused.content).toEqual([
      { type: 'text', text: 'Reading job may not call tool "guessed-write".' },
    ])
    expect(calls).toEqual([])

    const result = await client.callTool({ name: 'registered', arguments: { value: 7 } })
    expect(result).toEqual(returned)
    expect(calls).toEqual([{ name: 'registered', args: { value: 7 } }])
  } finally {
    await client.close()
    await proxy.close()
  }
})

test('writer proxy lists and calls only explicitly registered tools', async () => {
  const calls: string[] = []
  const upstream: ReaderMcpUpstream = {
    listTools: async () => ({
      tools: [
        {
          name: 'query-database',
          inputSchema: { type: 'object' },
          annotations: { readOnlyHint: true },
        },
        { name: 'update-task', inputSchema: { type: 'object' } },
      ],
    }),
    callTool: async (name) => {
      calls.push(name)
      return { content: [{ type: 'text', text: name }] }
    },
    close: async () => {},
  }
  const proxy = await createReaderMcpProxy(
    upstream,
    {
      server: 'project',
      projectServer: 'project',
      registeredTools: ['update-task'],
    },
    'writer',
  )
  const client = new Client({ name: 'writer-proxy-test', version: '1' })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await proxy.server.connect(serverTransport)
  await client.connect(clientTransport)
  try {
    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['update-task'])
    const refused = await client.callTool({ name: 'query-database', arguments: {} })
    expect(refused.isError).toBeTrue()
    expect(refused.content).toEqual([
      { type: 'text', text: 'Writing job may not call tool "query-database".' },
    ])
    expect(calls).toEqual([])
    await client.callTool({ name: 'update-task', arguments: {} })
    expect(calls).toEqual(['update-task'])
  } finally {
    await client.close()
    await proxy.close()
  }
})

test('writer command serves only the project writer_tools grant', async () => {
  const root = mkdtempSync(join(tmpdir(), 'writer-proxy-command-'))
  const main = join(root, 'main')
  const tree = join(root, 'tree')
  mkdirSync(main)
  mkdirSync(tree)
  const upstreamCalls: string[] = []
  const upstreamServer = new Server(
    { name: 'writer-command-upstream', version: '1' },
    { capabilities: { tools: {} } },
  )
  upstreamServer.setRequestHandler('tools/list', async () => ({
    tools: [
      { name: 'read-status', inputSchema: { type: 'object' } },
      { name: 'update-task', inputSchema: { type: 'object' } },
    ],
  }))
  upstreamServer.setRequestHandler('tools/call', async (request) => {
    upstreamCalls.push(request.params.name)
    return { content: [{ type: 'text', text: request.params.name }] }
  })
  const upstreamClient = new Client({ name: 'writer-command-upstream-client', version: '1' })
  const [upstreamClientTransport, upstreamServerTransport] = InMemoryTransport.createLinkedPair()
  await upstreamServer.connect(upstreamServerTransport)
  await upstreamClient.connect(upstreamClientTransport)
  try {
    await readerMcpProxyCommand('writer', 'project', 'tracker', tree, {
      projectByName: () => ({
        name: 'project',
        path: main,
        settings: {
          mcp: {
            reader_tools: { tracker: ['read-status'] },
            writer_tools: { tracker: ['update-task'] },
          },
        },
      }),
      retiredProjectByName: () => null,
      readMcpConfigResult: () => ({
        ok: true,
        path: join(main, '.mcp.json'),
        config: { tracker: { name: 'tracker', command: 'tracker-server' } },
      }),
      connectMcpToolClient: async () => ({
        client: upstreamClient,
        close: () => upstreamClient.close(),
      }),
      serveProxy: async (proxy) => {
        const client = new Client({ name: 'writer-command-client', version: '1' })
        const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
        await proxy.server.connect(serverTransport)
        await client.connect(clientTransport)
        try {
          expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual(['update-task'])
          expect((await client.callTool({ name: 'read-status', arguments: {} })).isError).toBeTrue()
          await client.callTool({ name: 'update-task', arguments: {} })
          expect(upstreamCalls).toEqual(['update-task'])
        } finally {
          await client.close()
          await proxy.close()
        }
      },
      environment: {},
      error: (line) => {
        throw new Error(line)
      },
      setExitCode: () => {},
    })
  } finally {
    await upstreamServer.close().catch(() => undefined)
    await upstreamClient.close().catch(() => undefined)
    rmSync(root, { recursive: true, force: true })
  }
})

test('command sanitizes a configured credential from an upstream startup failure', async () => {
  const root = mkdtempSync(join(tmpdir(), 'reader-proxy-command-'))
  const main = join(root, 'main')
  const tree = join(root, 'tree')
  mkdirSync(main)
  mkdirSync(tree)
  await Bun.write(join(main, '.keep'), '')
  await Bun.write(join(tree, '.keep'), '')
  const errors: string[] = []
  const exitCodes: number[] = []
  try {
    await readerMcpProxyCommand('reader', 'project', 'tracker', tree, {
      projectByName: () => ({ name: 'project', path: main, settings: {} }),
      retiredProjectByName: () => null,
      readMcpConfigResult: () => ({
        ok: true,
        path: join(main, '.mcp.json'),
        config: {
          tracker: {
            name: 'tracker',
            command: '/missing/server',
            args: ['--token', 'argument-credential-456'],
            env: { TRACKER_TOKEN: 'credential-value-123' },
          },
        },
      }),
      connectMcpToolClient: async () => {
        throw new Error(
          'upstream rejected credential-value-123 after spawn --token argument-credential-456',
        )
      },
      environment: { BOTTEGA_RUN_TOKEN: 'run-token-secret', PATH: '/bin' },
      error: (line) => errors.push(line),
      setExitCode: (code) => exitCodes.push(code),
    })
    expect(errors).toEqual([
      'MCP reader proxy for tracker could not start: upstream rejected [redacted] after spawn --token [redacted]',
    ])
    expect(errors.join('\n')).not.toContain('credential-value-123')
    expect(errors.join('\n')).not.toContain('argument-credential-456')
    expect(exitCodes).toEqual([1])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('command refuses an unknown proxy policy at its edge', async () => {
  const errors: string[] = []
  const exitCodes: number[] = []
  await readerMcpProxyCommand('admin', 'project', 'tracker', '/tree', {
    error: (line) => errors.push(line),
    setExitCode: (code) => exitCodes.push(code),
  })
  expect(errors).toEqual([
    'MCP admin proxy for tracker could not start: policy must be "reader" or "writer", received "admin"',
  ])
  expect(exitCodes).toEqual([1])
})

test('command sanitizes a helper-resolved header from an upstream startup failure', async () => {
  const root = mkdtempSync(join(tmpdir(), 'reader-proxy-helper-header-'))
  const main = join(root, 'main')
  const tree = join(root, 'tree')
  mkdirSync(main)
  mkdirSync(tree)
  await Bun.write(join(main, '.keep'), '')
  await Bun.write(join(tree, '.keep'), '')
  const errors: string[] = []
  const sentinel = 'sentinel-helper-header-token'
  try {
    await readerMcpProxyCommand('reader', 'project', 'tracker', tree, {
      projectByName: () => ({ name: 'project', path: main, settings: {} }),
      retiredProjectByName: () => null,
      readMcpConfigResult: () => ({
        ok: true,
        path: join(main, '.mcp.json'),
        config: {
          tracker: {
            name: 'tracker',
            url: 'https://example.test/mcp',
            headersHelper: './resolve-headers tracker',
          },
        },
      }),
      resolveMcpHeaders: async () => ({ Authorization: sentinel }),
      connectMcpToolClient: async () => {
        throw new Error(`upstream rejected ${sentinel}`)
      },
      environment: { PATH: '/bin' },
      error: (line) => errors.push(line),
      setExitCode: () => {},
    })
    expect(errors).toEqual([
      'MCP reader proxy for tracker could not start: upstream rejected [redacted]',
    ])
    expect(errors.join('\n')).not.toContain(sentinel)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('command resolves the platform’s own server without a tree entry, and a tree entry still wins', async () => {
  const root = mkdtempSync(join(tmpdir(), 'reader-proxy-platform-'))
  const main = join(root, 'main')
  const tree = join(root, 'tree')
  mkdirSync(main)
  mkdirSync(tree)
  await Bun.write(join(main, '.keep'), '')
  await Bun.write(join(tree, '.keep'), '')
  const launches: Array<{ command?: string; args?: string[]; cwd?: string }> = []
  const upstreamEnvironments: Record<string, string>[] = []
  const errors: string[] = []
  const common = {
    projectByName: () => ({ name: PLATFORM_SLUG, path: main, settings: {} }),
    retiredProjectByName: () => null,
    environment: {
      PATH: '/bin',
      HOME: '/run/home',
      BOTTEGA_ORCHESTRATOR_DB: '/state/orchestrator/orchestrator.db',
    },
    error: (line: string) => errors.push(line),
    setExitCode: () => {},
    connectMcpToolClient: async (
      launch: { command?: string; args?: string[]; cwd?: string },
      environment: Record<string, string>,
    ) => {
      launches.push(launch)
      upstreamEnvironments.push(environment)
      throw new Error('upstream unavailable in this test')
    },
  }
  try {
    const configs: Record<string, McpServerConfig>[] = [
      {},
      {
        [MCP_SERVER_NAME]: {
          name: MCP_SERVER_NAME,
          command: '/project/bin/own-server',
          args: ['--own'],
        },
      },
    ]
    for (const config of configs) {
      await readerMcpProxyCommand('reader', PLATFORM_SLUG, MCP_SERVER_NAME, tree, {
        ...common,
        readMcpConfigResult: () => ({ ok: true, path: join(main, '.mcp.json'), config }),
      })
    }
    expect(errors.join('\n')).not.toContain('is not configured in')
    expect(launches.map((launch) => launch.args)).toEqual([['mcp', 'serve'], ['--own']])
    expect(launches[0]!.cwd).toBe(tree)
    expect(launches[0]!.command?.endsWith(join('bin', PLATFORM_SLUG))).toBe(true)
    // The built-in upstream reaches the operator's store; the tree's own entry
    // is a project launch and keeps the narrow allowlist.
    expect(upstreamEnvironments[0]).toEqual({
      PATH: '/bin',
      HOME: '/run/home',
      BOTTEGA_ORCHESTRATOR_DB: '/state/orchestrator/orchestrator.db',
    })
    expect(upstreamEnvironments[1]).toEqual({ PATH: '/bin', HOME: '/run/home' })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('command falls back to the built-in launch when the launch file is absent and still reports a broken one', async () => {
  const root = mkdtempSync(join(tmpdir(), 'reader-proxy-fallback-'))
  const main = join(root, 'main')
  const tree = join(root, 'tree')
  mkdirSync(main)
  mkdirSync(tree)
  await Bun.write(join(main, '.keep'), '')
  await Bun.write(join(tree, '.keep'), '')
  const path = join(main, '.mcp.json')
  const launches: Array<{ command?: string; args?: string[]; cwd?: string }> = []
  const errors: string[] = []
  const common = {
    projectByName: () => ({ name: PLATFORM_SLUG, path: main, settings: {} }),
    retiredProjectByName: () => null,
    environment: {},
    error: (line: string) => errors.push(line),
    setExitCode: () => {},
    connectMcpToolClient: async (launch: { command?: string; args?: string[]; cwd?: string }) => {
      launches.push(launch)
      throw new Error('upstream unavailable in this test')
    },
  }
  try {
    // The platform's own server is registered at user scope, so a tree with no
    // launch file at all still starts the installed binary serving it.
    await readerMcpProxyCommand('reader', PLATFORM_SLUG, MCP_SERVER_NAME, tree, {
      ...common,
      readMcpConfigResult: () => ({ ok: false, path, reason: 'missing' }),
    })
    // The same absence still refuses a name no installation answers for.
    await readerMcpProxyCommand('reader', PLATFORM_SLUG, 'tracker', tree, {
      ...common,
      readMcpConfigResult: () => ({ ok: false, path, reason: 'missing' }),
    })
    // A broken file is reported for every name, the platform's included.
    await readerMcpProxyCommand('reader', PLATFORM_SLUG, MCP_SERVER_NAME, tree, {
      ...common,
      readMcpConfigResult: () => ({ ok: false, path, reason: 'invalid' }),
    })
    expect(launches.map((launch) => launch.args)).toEqual([['mcp', 'serve']])
    expect(launches[0]!.cwd).toBe(tree)
    expect(launches[0]!.command?.endsWith(join('bin', PLATFORM_SLUG))).toBe(true)
    expect(errors.filter((line) => !line.endsWith('upstream unavailable in this test'))).toEqual([
      `MCP reader proxy for tracker could not start: MCP configuration is missing at ${path}`,
      `MCP reader proxy for ${MCP_SERVER_NAME} could not start: MCP configuration is not valid JSON at ${path}`,
    ])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('command distinguishes unavailable launch files and refuses the registered checkout', async () => {
  const root = mkdtempSync(join(tmpdir(), 'reader-proxy-paths-'))
  const errors: string[] = []
  try {
    const project = { name: 'project', path: root, settings: {} }
    const common = {
      projectByName: () => project,
      retiredProjectByName: () => null,
      environment: {},
      error: (line: string) => errors.push(line),
      setExitCode: () => {},
    }
    await readerMcpProxyCommand('reader', 'project', 'tracker', root, {
      ...common,
      readMcpConfigResult: () => ({
        ok: true,
        path: join(root, '.mcp.json'),
        config: {},
      }),
    })
    expect(errors.pop()).toContain(
      `run tree ${JSON.stringify(root)} is the registered main checkout`,
    )

    const tree = join(root, 'tree')
    mkdirSync(tree)
    await Bun.write(join(tree, '.keep'), '')
    for (const result of [
      { ok: false as const, path: join(root, '.mcp.json'), reason: 'missing' as const },
      { ok: false as const, path: join(root, '.mcp.json'), reason: 'invalid' as const },
      { ok: true as const, path: join(root, '.mcp.json'), config: {} },
    ]) {
      await readerMcpProxyCommand('reader', 'project', 'tracker', tree, {
        ...common,
        readMcpConfigResult: () => result,
      })
    }
    expect(errors).toEqual([
      expect.stringContaining(`MCP configuration is missing at ${join(root, '.mcp.json')}`),
      expect.stringContaining(`MCP configuration is not valid JSON at ${join(root, '.mcp.json')}`),
      expect.stringContaining(
        `server "tracker" is not configured in ${join(root, '.mcp.json')}; add its launch definition there`,
      ),
    ])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
