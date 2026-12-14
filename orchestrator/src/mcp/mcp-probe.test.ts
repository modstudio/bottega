import { expect, test } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { specTypeSchemas } from '@modelcontextprotocol/server'
import { MCP_SERVER_NAME, PLATFORM_SLUG, WORKER_MCP_SERVER_NAME } from '../../../shared/brand.ts'
import {
  decodeMessages,
  disabledProjectMcpServers,
  type McpServerConfig,
  mcpCallEvidence,
  mcpRequestsAnswered,
  mcpToolCallsObservable,
  mintStdioPingServer,
  probeMcpServer,
  readMcpConfig,
  resolveMcpServerLaunch,
  resolveMcpServerLaunchFromRead,
} from './mcp-probe.ts'

test('MCP observation ignores reply words and completed non-minted tools', () => {
  const replyText = { kind: 'text', text: 'I called ping and received pong' }
  expect(
    mcpToolCallsObservable([
      replyText,
      { kind: 'tool', title: 'shell', toolKind: 'execute', status: 'completed' },
      {
        kind: 'tool',
        title: 'ping',
        toolKind: 'mcp',
        server: 'another-server',
        status: 'completed',
      },
    ]),
  ).toBe(false)
})

test('MCP observation accepts each native minted ping event shape only after completion', () => {
  const completed = { status: 'completed' as const }
  const grokCompletion = {
    kind: 'tool',
    phase: 'update' as const,
    title: 'grok-1',
    toolCallId: 'grok-1',
    ...completed,
  }
  expect(
    mcpToolCallsObservable([
      { kind: 'tool', title: 'ping', toolKind: 'mcp', server: 'minted', ...completed },
    ]),
  ).toBe(true)
  expect(
    mcpToolCallsObservable([
      { kind: 'tool', title: 'ping', toolKind: 'ping', toolCallId: 'grok-1' },
      grokCompletion,
    ]),
  ).toBe(true)
  expect(
    mcpToolCallsObservable([
      { kind: 'tool', title: 'minted: ping', toolKind: 'other', ...completed },
    ]),
  ).toBe(true)
  expect(
    mcpToolCallsObservable([
      { kind: 'tool', title: 'ping', toolKind: 'mcp', server: 'minted', status: 'in_progress' },
    ]),
  ).toBe(false)
})

test('the stdio probe waits only for responses to the requests it sent', () => {
  const requestIds = [1, 'list']
  expect(
    mcpRequestsAnswered(requestIds, [
      { jsonrpc: '2.0', id: 1, result: {} },
      { jsonrpc: '2.0', id: 'list', result: { tools: [] } },
    ]),
  ).toBe(true)
  expect(
    mcpRequestsAnswered(requestIds, [
      { jsonrpc: '2.0', id: 1, result: {} },
      { jsonrpc: '2.0', id: 'list', error: { code: -32601, message: 'not found' } },
    ]),
  ).toBe(true)
  expect(mcpRequestsAnswered([], [{ jsonrpc: '2.0', method: 'notifications/ready' }])).toBe(true)
  expect(mcpRequestsAnswered(requestIds, [{ jsonrpc: '2.0', id: 1, result: {} }])).toBe(false)
  expect(mcpRequestsAnswered(requestIds, [{ jsonrpc: '2.0', id: 99, result: {} }])).toBe(false)
})

test('computes the complement only for declared worker MCP scope', () => {
  const names = ['orch', 'starship', 'stopal']
  expect(disabledProjectMcpServers(names, undefined)).toEqual([])
  expect(disabledProjectMcpServers(names, [])).toEqual(names)
  expect(disabledProjectMcpServers(names, ['starship'])).toEqual(['orch', 'stopal'])
})

test('a tree entry wins, the platform serves its own name, and nothing else resolves', () => {
  const binary = `/opt/${PLATFORM_SLUG}/bin/${PLATFORM_SLUG}`
  // Bottega's own server is registered at user scope, so a reader launch for it
  // needs no tree entry: the name resolves to the installed binary serving it.
  expect(resolveMcpServerLaunch({}, MCP_SERVER_NAME, binary)).toEqual({
    name: MCP_SERVER_NAME,
    command: binary,
    args: ['mcp', 'serve'],
  })

  const ownEntry: McpServerConfig = {
    name: MCP_SERVER_NAME,
    command: '/project/bin/own-server',
    args: ['--own'],
  }
  expect(resolveMcpServerLaunch({ [MCP_SERVER_NAME]: ownEntry }, MCP_SERVER_NAME, binary)).toEqual(
    ownEntry,
  )

  // The worker ask channel and an unknown project server are not resolved here:
  // nothing in the tree or the installation starts them under that name.
  expect(resolveMcpServerLaunch({}, WORKER_MCP_SERVER_NAME, binary)).toBeNull()
  expect(resolveMcpServerLaunch({}, 'tracker', binary)).toBeNull()
})

test('only an absent launch file lets the platform name resolve to the built-in launch', () => {
  const binary = `/opt/${PLATFORM_SLUG}/bin/${PLATFORM_SLUG}`
  const path = '/project/.mcp.json'

  // An absent file is no evidence about any name, so the platform's own server
  // still starts, from the installed binary.
  expect(
    resolveMcpServerLaunchFromRead({ ok: false, path, reason: 'missing' }, MCP_SERVER_NAME, binary),
  ).toEqual({
    config: { name: MCP_SERVER_NAME, command: binary, args: ['mcp', 'serve'] },
    builtIn: true,
  })

  // A file that could not be read names no server, the platform's included.
  for (const reason of ['invalid', 'unreadable'] as const) {
    expect(
      resolveMcpServerLaunchFromRead({ ok: false, path, reason }, MCP_SERVER_NAME, binary),
    ).toBeNull()
  }

  // A tree entry wins, and is a project launch rather than the built-in one.
  const ownEntry: McpServerConfig = { name: MCP_SERVER_NAME, command: '/project/bin/own-server' }
  expect(
    resolveMcpServerLaunchFromRead(
      { ok: true, path, config: { [MCP_SERVER_NAME]: ownEntry } },
      MCP_SERVER_NAME,
      binary,
    ),
  ).toEqual({ config: ownEntry, builtIn: false })

  // Any other name is served only when a readable file names it.
  expect(
    resolveMcpServerLaunchFromRead({ ok: true, path, config: {} }, 'tracker', binary),
  ).toBeNull()
  expect(
    resolveMcpServerLaunchFromRead({ ok: false, path, reason: 'missing' }, 'tracker', binary),
  ).toBeNull()
})

test('headersHelper survives parsing only when it is a non-empty string', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-helper-parse-'))
  writeFileSync(
    join(dir, '.mcp.json'),
    JSON.stringify({
      mcpServers: {
        valid: { url: 'https://example.test/mcp', headersHelper: './headers valid' },
        numeric: { url: 'https://example.test/mcp', headersHelper: 42 },
        empty: { url: 'https://example.test/mcp', headersHelper: '' },
      },
    }),
  )

  const parsed = readMcpConfig(dir)
  expect(parsed.valid?.headersHelper).toBe('./headers valid')
  expect(parsed.numeric?.headersHelper).toBeUndefined()
  expect(parsed.empty?.headersHelper).toBeUndefined()
})

test('a successful orchestrator tool probe leaves worker attachment unverified', () => {
  expect(
    mcpCallEvidence({
      server: 'starship',
      tool: 'task_list',
      ok: true,
      error: null,
      durationMs: 12,
      detail: 'called task_list',
      namesSeen: ['starship'],
    }),
  ).toEqual({
    connected: null,
    error: `${PLATFORM_SLUG} agent probe ok: task_list; worker attachment unverified`,
  })
})

test('the newline-only minted server answers initialize, tools/list and tools/call through the probe', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-probe-newline-'))
  mintStdioPingServer(dir)
  const result = await probeMcpServer({
    server: 'minted',
    config: readMcpConfig(dir).minted,
    cwd: dir,
    env: { ...process.env } as Record<string, string>,
    probeTool: 'ping',
  })
  expect(result.ok).toBe(true)
  expect(result.listedTools).toEqual(['ping'])
  expect(result.tool).toBe('ping')
  expect(result.detail).toBe('listed: 1 tools; called ping')
})

test('the minted server returns MCP-spec initialize, tools/list and tools/call results', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-probe-spec-'))
  const server = mintStdioPingServer(dir)
  const child = Bun.spawn([process.execPath, server], {
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const timeout = setTimeout(() => child.kill(), 2_000)

  try {
    const requests = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'ping', arguments: {} } },
    ]
    child.stdin.write(`${requests.map((request) => JSON.stringify(request)).join('\n')}\n`)
    child.stdin.end()

    const stdout = await new Response(child.stdout).text()
    expect(await child.exited).toBe(0)
    const replies = stdout
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { result: unknown })
    expect(replies).toHaveLength(3)

    const schemas = [
      specTypeSchemas.InitializeResult,
      specTypeSchemas.ListToolsResult,
      specTypeSchemas.CallToolResult,
    ]
    for (const [index, schema] of schemas.entries()) {
      const validation = await schema['~standard'].validate(replies[index]!.result)
      expect('issues' in validation ? validation.issues : undefined).toBeUndefined()
    }
  } finally {
    clearTimeout(timeout)
    child.kill()
    await child.exited
  }
})

test('a tools/call result with isError fails the in-process probe and sanitizes its text', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-probe-error-'))
  mintStdioPingServer(dir, 'refused secret-value-123')
  const result = await probeMcpServer({
    server: 'minted',
    config: { ...readMcpConfig(dir).minted!, env: { TOKEN: 'secret-value-123' } },
    cwd: dir,
    env: { ...process.env } as Record<string, string>,
    probeTool: 'ping',
  })
  expect(result.ok).toBe(false)
  expect(result.error).toBe('refused [redacted]')
  expect(result.listedTools).toEqual(['ping'])
})

test('a reply line with multi-byte text is not lost to the line after it', () => {
  const first = { jsonrpc: '2.0', id: 1, result: { text: 'refusé — 拒否' } }
  const second = { jsonrpc: '2.0', method: 'notifications/message' }
  const stdout = Buffer.from(`${JSON.stringify(first)}\n${JSON.stringify(second)}\n`)
  expect(decodeMessages(stdout)).toEqual([first, second])
})

test('a Content-Length frame is still decoded whole, even when its body spans lines', () => {
  const framed = { jsonrpc: '2.0', id: 1, result: { text: 'refusé' } }
  const body = Buffer.from(JSON.stringify(framed, null, 2))
  const after = { jsonrpc: '2.0', method: 'notifications/message' }
  const stdout = Buffer.concat([
    Buffer.from(`Content-Length: ${body.length}\r\n\r\n`),
    body,
    Buffer.from(`${JSON.stringify(after)}\n`),
  ])
  expect(decodeMessages(stdout)).toEqual([framed, after])
})
