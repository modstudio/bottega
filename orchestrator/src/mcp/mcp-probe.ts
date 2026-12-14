import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'

/** True when a transcript contains a completed MCP/tool call the probe can observe. */
import { MCP_SERVER_NAME, PLATFORM_SLUG, WORKER_MCP_SERVER_NAME } from '../../../shared/brand.ts'
import { bottegaMcpServeArgv, sourceBunExecutable } from '../../../shared/self-spawn.ts'
import { resolveProjectMcpCommand } from './mcp-command.ts'
import { type McpHeadersConfig, resolveMcpHeaders } from './mcp-headers-helper.ts'

const MINTED_SERVER = 'minted'
const MINTED_TOOL = 'ping'

type McpProbeEvent = {
  kind: string
  phase?: 'start' | 'update'
  status?: string
  toolCallId?: string
  title?: string
  toolKind?: string
  server?: string
  text?: string
}

function isMintedPing(event: McpProbeEvent): boolean {
  if (event.server === MINTED_SERVER) return event.title === MINTED_TOOL
  // Grok exposes the one probe tool by its native tool identity. Goose ACP
  // renders an extension tool title as "server: tool".
  return (
    (event.title === MINTED_TOOL && event.toolKind === MINTED_TOOL) ||
    event.title === `${MINTED_SERVER}: ${MINTED_TOOL}`
  )
}

/** True only when the harness completed the minted probe server's native ping tool. */
export function mcpToolCallsObservable(events: McpProbeEvent[]): boolean {
  const tools = events.filter((event) => event.kind === 'tool')
  const mintedCallIds = new Set(
    tools.flatMap((event) => (isMintedPing(event) && event.toolCallId ? [event.toolCallId] : [])),
  )
  return tools.some(
    (event) =>
      event.status === 'completed' &&
      (isMintedPing(event) || (event.toolCallId ? mintedCallIds.has(event.toolCallId) : false)),
  )
}

/** Mint a one-tool stdio MCP server used by the registration MCP probe. */
export function mintStdioPingServer(dir: string, toolErrorText?: string): string {
  const server = join(dir, 'minted-mcp-server.ts')
  writeFileSync(
    server,
    `
let buf = Buffer.alloc(0)
const reply = (id, result) => {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n')
}
process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk])
  while (true) {
    const newline = buf.indexOf(0x0a)
    if (newline < 0) return
    const line = buf.subarray(0, newline).toString('utf8').trim()
    buf = buf.subarray(newline + 1)
    if (!line) continue
    let message
    try {
      message = JSON.parse(line)
    } catch {
      continue
    }
    if (message.method === 'initialize') reply(message.id, { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'minted' } })
    else if (message.method === 'tools/list') reply(message.id, { tools: [{ name: 'ping', inputSchema: { type: 'object' } }] })
    else if (message.method === 'tools/call') reply(message.id, ${
      toolErrorText
        ? `{ isError: true, content: [{ type: 'text', text: ${JSON.stringify(toolErrorText)} }] }`
        : `{ content: [{ type: 'text', text: 'pong' }] }`
    })
  }
})
`,
  )
  writeFileSync(
    join(dir, '.mcp.json'),
    JSON.stringify({
      mcpServers: { minted: { command: sourceBunExecutable(), args: [server] } },
    }),
  )
  return server
}

export type McpProbeResult = {
  server: string
  tool: string
  ok: boolean
  error: string | null
  durationMs: number
  detail: string | null
  namesSeen: string[]
  /** Tool catalogue returned by tools/list. Absent on old evidence and failed listings. */
  listedTools?: string[]
}

/** One server's launch as an `.mcp.json` entry holds it, before the key names it. */
export type McpServerConfig = McpHeadersConfig & {
  command?: string
  args?: string[]
  env?: Record<string, string>
}

export type McpServerEntry = Omit<McpServerConfig, 'name'>

/** Return checkout servers withheld from this project's workers. */
export function disabledProjectMcpServers(
  names: string[],
  allowed: string[] | undefined,
): string[] {
  if (allowed === undefined) return []
  const allow = new Set(allowed)
  return names.filter((name) => !allow.has(name))
}

const ALLOWED_EXTRA_SERVERS = new Set([WORKER_MCP_SERVER_NAME, MCP_SERVER_NAME])
const MCP_PROBE_ERROR_LIMIT = 400

/** Remove configured credentials from probe errors before they become durable evidence. */
export function sanitizeProbeError(text: string, secrets: string[]): string {
  let sanitized = text
  const longestFirst = [...new Set(secrets.filter(Boolean))].sort(
    (left, right) => right.length - left.length,
  )
  for (const secret of longestFirst) sanitized = sanitized.replaceAll(secret, '[redacted]')
  return sanitized.slice(0, MCP_PROBE_ERROR_LIMIT)
}

export function probeSecrets(config: McpServerConfig | undefined): string[] {
  const headers = Object.values(config?.headers ?? {})
  const headerTokens = headers.flatMap((value) =>
    value.split(/\s+/).filter((token) => token.length >= 8),
  )
  const env = Object.values(config?.env ?? {}).filter((value) => value.length >= 8)
  // A launch argument can carry a credential as readily as an environment value.
  const args = (config?.args ?? []).filter((value) => value.length >= 8)
  const helper = config?.headersHelper ?? ''
  const helperTokens = helper.split(/\s+/).filter((token) => token.length >= 8)
  return [...headers.filter(Boolean), ...headerTokens, ...env, ...args, helper, ...helperTokens]
}

export function namesSeenAt(cwd: string): string[] {
  return [...new Set([...Object.keys(readMcpConfig(cwd)), ...ALLOWED_EXTRA_SERVERS])]
}

const parsedHeadersHelper = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 ? value : undefined

function parsedMcpConfig(parsed: unknown): Record<string, McpServerConfig> {
  if (!parsed || typeof parsed !== 'object') return {}
  const root = parsed as Record<string, unknown>
  const servers = (root.mcpServers ?? root.servers ?? {}) as Record<string, unknown>
  const out: Record<string, McpServerConfig> = {}
  for (const [name, value] of Object.entries(servers)) {
    if (!value || typeof value !== 'object') continue
    const entry = value as Record<string, unknown>
    const headers =
      entry.headers && typeof entry.headers === 'object' && !Array.isArray(entry.headers)
        ? Object.fromEntries(
            Object.entries(entry.headers as Record<string, unknown>).filter(
              (item): item is [string, string] => typeof item[1] === 'string',
            ),
          )
        : undefined
    out[name] = {
      name,
      url: typeof entry.url === 'string' ? entry.url : undefined,
      headersHelper: parsedHeadersHelper(entry.headersHelper),
      command: typeof entry.command === 'string' ? entry.command : undefined,
      args: Array.isArray(entry.args)
        ? entry.args.filter((item): item is string => typeof item === 'string')
        : undefined,
      env:
        entry.env && typeof entry.env === 'object' && !Array.isArray(entry.env)
          ? Object.fromEntries(
              Object.entries(entry.env as Record<string, unknown>).filter(
                (item): item is [string, string] => typeof item[1] === 'string',
              ),
            )
          : undefined,
      ...(headers === undefined ? {} : { headers }),
    }
  }
  return out
}

export type McpConfigReadResult =
  | { ok: true; path: string; config: Record<string, McpServerConfig> }
  | { ok: false; path: string; reason: 'missing' | 'unreadable' | 'invalid'; detail?: string }

/** Read a launch file while preserving why a proxy could not inspect it. */
export function readMcpConfigResult(cwd: string): McpConfigReadResult {
  const path = resolve(cwd, '.mcp.json')
  if (!existsSync(path)) return { ok: false, path, reason: 'missing' }
  let source: string
  try {
    source = readFileSync(path, 'utf8')
  } catch (error) {
    return {
      ok: false,
      path,
      reason: 'unreadable',
      detail: String((error as Error)?.message ?? error).replaceAll(/\s+/g, ' '),
    }
  }
  try {
    return { ok: true, path, config: parsedMcpConfig(JSON.parse(source)) }
  } catch {
    return { ok: false, path, reason: 'invalid' }
  }
}

export function readMcpConfig(cwd: string): Record<string, McpServerConfig> {
  const result = readMcpConfigResult(cwd)
  return result.ok ? result.config : {}
}

/**
 * Bottega's own MCP server launch as one `.mcp.json` entry, from the argv
 * written once in shared/self-spawn.ts. The binary is injectable because the
 * caller names the installation that serves it.
 */
export function bottegaMcpServerEntry(binary: string): McpServerEntry {
  const [command, ...args] = bottegaMcpServeArgv(binary)
  return { command: command!, args }
}

/** The executable of the running installation, which serves Bottega's own MCP server. */
export function bottegaMcpBinary(): string {
  return bottegaMcpServeArgv()[0]!
}

/**
 * Resolve one server name to the launch a run starts it with.
 *
 * The tree's own `.mcp.json` entry wins. Bottega's own MCP server is registered
 * at user scope instead of in the tree, so its name resolves to the platform's
 * built-in launch where the tree does not define it. Null means no configured
 * launch starts the name at all.
 */
export function resolveMcpServerLaunch(
  config: Record<string, McpServerConfig>,
  serverName: string,
  bottegaBinary: string,
): McpServerConfig | null {
  const configured = config[serverName]
  if (configured) return configured
  if (serverName !== MCP_SERVER_NAME) return null
  return { name: serverName, ...bottegaMcpServerEntry(bottegaBinary) }
}

/** One name's launch, and whether the platform's built-in server stands in for it. */
export type McpServerLaunchResolution = {
  config: McpServerConfig
  /**
   * The built-in launch answers this name rather than a `.mcp.json` entry, so
   * the upstream needs the platform's own launch variables to find its store.
   */
  builtIn: boolean
}

/**
 * Resolve one server name from how the tree's launch file read.
 *
 * The built-in launch stands in for Bottega's own server name only where the
 * file is absent. A file that could not be read names no server — the
 * platform's own included — so a broken `.mcp.json` is reported rather than
 * read as an absent one, and every caller judges that file the same way. Null
 * means no launch starts the name at all.
 */
export function resolveMcpServerLaunchFromRead(
  read: McpConfigReadResult,
  serverName: string,
  bottegaBinary: string,
): McpServerLaunchResolution | null {
  const configured = read.ok ? read.config[serverName] : undefined
  if (configured) return { config: configured, builtIn: false }
  if (serverName !== MCP_SERVER_NAME) return null
  if (!read.ok && read.reason !== 'missing') return null
  const builtIn = resolveMcpServerLaunch({}, serverName, bottegaBinary)
  return builtIn ? { config: builtIn, builtIn: true } : null
}

function mcpEndpointAllowlist(url: string | null | undefined): string[] {
  if (!url) return []
  try {
    const parsed = new URL(url)
    const host = parsed.hostname
    if (!host) return []
    const names = [host]
    if (parsed.port) names.push(`${host}:${parsed.port}`)
    return names
  } catch {
    return []
  }
}

export function mcpConfigAllowlist(
  config: Record<string, McpServerConfig> | null | undefined,
): string[] {
  return [
    ...new Set(Object.values(config ?? {}).flatMap((server) => mcpEndpointAllowlist(server.url))),
  ]
}

/**
 * A tree is the wrong project's only when the REQUIRED server is absent and
 * another project's server is what the tree sees instead, such as a worktree
 * discovering a different .mcp.json. Bottega's .mcp.json
 * registers every project's server deliberately, so extra names beside a
 * present required server are not evidence of anything.
 */
export function wrongProjectReason(required: string, namesSeen: string[]): string | null {
  if (ALLOWED_EXTRA_SERVERS.has(required)) return null
  if (namesSeen.includes(required)) return null
  const extra = namesSeen.filter((name) => name && !ALLOWED_EXTRA_SERVERS.has(name))
  return extra.length ? `wrong project: saw ${extra.join(', ')} and not ${required}` : null
}

/** MCP stdio framing is one JSON message per line; a reply never carries headers. */
function encodeMessage(payload: unknown): Buffer {
  return Buffer.from(`${JSON.stringify(payload)}\n`)
}

function parsedOrSkipped(text: string): unknown[] {
  if (!text) return []
  try {
    return [JSON.parse(text)]
  } catch {
    return []
  }
}

/**
 * Take one framed message off the front of the buffer: a Content-Length frame,
 * or one line cut by bytes. Null when a Content-Length frame is incomplete.
 */
function nextFrame(rest: Buffer): { messages: unknown[]; rest: Buffer } | null {
  const match = /^Content-Length:\s*(\d+)\r\n\r\n/i.exec(rest.toString('utf8'))
  if (match) {
    const offset = match[0].length
    const end = offset + Number(match[1])
    if (rest.length < end) return null
    return {
      messages: parsedOrSkipped(rest.subarray(offset, end).toString('utf8')),
      rest: rest.subarray(end),
    }
  }
  const newline = rest.indexOf(0x0a)
  const lineEnd = newline < 0 ? rest.length : newline
  return {
    messages: parsedOrSkipped(rest.subarray(0, lineEnd).toString('utf8').trim()),
    rest: newline < 0 ? Buffer.alloc(0) : rest.subarray(newline + 1),
  }
}

/** Parse newline-delimited replies, still tolerating the Content-Length framing. */
export function decodeMessages(buffer: Buffer): unknown[] {
  const messages: unknown[] = []
  let rest = buffer
  while (rest.length) {
    const frame = nextFrame(rest)
    if (!frame) break
    messages.push(...frame.messages)
    rest = frame.rest
  }
  return messages
}

type JsonRpcId = string | number | null

/** True once every request id sent by the probe has appeared in a response. */
export function mcpRequestsAnswered(requestIds: JsonRpcId[], messages: unknown[]): boolean {
  const responseIds = new Set<JsonRpcId>()
  for (const message of messages) {
    if (!message || typeof message !== 'object' || !Object.hasOwn(message, 'id')) continue
    if (!Object.hasOwn(message, 'result') && !Object.hasOwn(message, 'error')) continue
    const id = (message as { id?: unknown }).id
    if (typeof id === 'string' || typeof id === 'number' || id === null) responseIds.add(id)
  }
  return requestIds.every((id) => responseIds.has(id))
}

async function stdioRpc(
  command: string,
  args: string[],
  cwd: string,
  env: Record<string, string>,
  messages: unknown[],
  timeoutMs = 8_000,
): Promise<{ ok: boolean; messages: unknown[]; error: string | null }> {
  const proc = Bun.spawn([command, ...args], {
    cwd,
    env,
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const writer = proc.stdin
  if (!writer) {
    proc.kill()
    return { ok: false, messages: [], error: 'stdio MCP server has no stdin' }
  }
  for (const message of messages) writer.write(encodeMessage(message))
  const requestIds = messages.flatMap((message): JsonRpcId[] => {
    if (!message || typeof message !== 'object' || !Object.hasOwn(message, 'id')) return []
    const id = (message as { id?: unknown }).id
    return typeof id === 'string' || typeof id === 'number' || id === null ? [id] : []
  })
  let stdinEnded = false
  const endStdin = () => {
    if (stdinEnded) return
    stdinEnded = true
    writer.end()
  }
  if (mcpRequestsAnswered(requestIds, [])) endStdin()
  const timer = setTimeout(() => {
    try {
      proc.kill()
    } catch {
      /* gone */
    }
  }, timeoutMs)
  const stdoutChunks: Buffer[] = []
  const readStdout = async () => {
    const reader = proc.stdout.getReader()
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) break
      stdoutChunks.push(Buffer.from(chunk.value))
      const decoded = decodeMessages(Buffer.concat(stdoutChunks))
      if (mcpRequestsAnswered(requestIds, decoded)) endStdin()
    }
  }
  const [, stderr] = await Promise.all([readStdout(), new Response(proc.stderr).text()])
  const exit = await proc.exited
  clearTimeout(timer)
  const decoded = decodeMessages(Buffer.concat(stdoutChunks))
  if (!decoded.length && exit !== 0) {
    return { ok: false, messages: [], error: stderr.trim() || `stdio MCP server exited ${exit}` }
  }
  return { ok: true, messages: decoded, error: stderr.trim() || null }
}

async function httpRpc(
  url: string,
  messages: unknown[],
  headers: Record<string, string> | undefined,
  cwd: string,
  env: Record<string, string>,
  wrap?: (command: string, args: string[]) => string[] | Promise<string[]>,
  timeoutMs = 8_000,
): Promise<{ ok: boolean; messages: unknown[]; error: string | null }> {
  const replies: unknown[] = []
  const script = `const url=process.argv[1], body=process.argv[2];
const configured=JSON.parse(await Bun.stdin.text());
const headers=new Headers({'content-type':'application/json',accept:'application/json, text/event-stream'});
for(const [name,value] of Object.entries(configured))headers.set(name,value);
const res=await fetch(url,{method:'POST',headers,body});
const text=await res.text(); process.stdout.write(text); process.exit(res.ok?0:1)`
  for (const message of messages) {
    if (
      typeof message === 'object' &&
      message &&
      'method' in message &&
      String((message as { method: string }).method).startsWith('notifications/')
    ) {
      continue
    }
    const raw = [process.execPath, '--no-env-file', '-e', script, url, JSON.stringify(message)]
    const argv = wrap ? await wrap(raw[0]!, raw.slice(1)) : raw
    const proc = Bun.spawn(argv, { cwd, env, stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' })
    proc.stdin.write(JSON.stringify(headers ?? {}))
    proc.stdin.end()
    const timer = setTimeout(() => {
      try {
        proc.kill()
      } catch {
        /* gone */
      }
    }, timeoutMs)
    const [stdout, stderr, exit] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    clearTimeout(timer)
    if (exit !== 0) {
      const combined = [stderr.trim(), stdout.trim()].filter(Boolean).join('\n')
      // Unbounded here: sanitizeProbeError bounds after redacting, so no cut can split a secret.
      return { ok: false, messages: replies, error: combined || `HTTP probe exited ${exit}` }
    }
    try {
      replies.push(JSON.parse(stdout))
    } catch {
      return { ok: false, messages: replies, error: stdout || 'HTTP probe returned non-JSON' }
    }
  }
  return { ok: true, messages: replies, error: null }
}

function toolNames(messages: unknown[]): string[] {
  const names: string[] = []
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue
    const result = (message as { result?: { tools?: { name?: string }[] } }).result
    for (const tool of result?.tools ?? []) if (tool.name) names.push(tool.name)
  }
  return names
}

function toolResultError(messages: unknown[]): string | null {
  for (const message of messages) {
    const response = message as {
      result?: { isError?: boolean; content?: { type?: string; text?: string }[] }
    }
    if (response?.result?.isError !== true) continue
    return (
      response.result.content
        ?.filter((item) => item.type === 'text' && typeof item.text === 'string')
        .map((item) => item.text)
        .join('\n') || 'MCP tool returned an error'
    )
  }
  return null
}

function finishToolCall(
  result: McpProbeResult,
  messages: unknown[],
  secrets: string[],
  listedCount: number,
  tool: string,
): McpProbeResult {
  const error = toolResultError(messages)
  if (error) {
    result.ok = false
    result.error = sanitizeProbeError(error, secrets)
  } else {
    result.detail = `listed: ${listedCount} tools; called ${tool}`
  }
  return result
}

type ProbeRpcResult = { ok: boolean; messages: unknown[]; error: string | null }
type ProbeInput = {
  server: string
  config: McpServerConfig | undefined
  cwd: string
  env: Record<string, string>
  probeTool?: string | null
  wrap?: (command: string, args: string[]) => string[] | Promise<string[]>
}

async function dynamicHeaderHttpRpc(
  input: {
    config: McpServerConfig
    cwd: string
    env: Record<string, string>
    wrap?: (command: string, args: string[]) => string[] | Promise<string[]>
  },
  messages: unknown[],
  secrets: string[],
): Promise<ProbeRpcResult> {
  const headers = await resolveMcpHeaders(input.config, input.cwd, input.env, input.wrap)
  secrets.push(...probeSecrets({ ...input.config, headers }))
  return httpRpc(input.config.url!, messages, headers, input.cwd, input.env, input.wrap)
}

function rpcMessageError(messages: unknown[]): string | undefined {
  return messages
    .map((message) => (message as { error?: { message?: string } })?.error?.message)
    .find(Boolean)
}

async function initialProbeRpc(
  input: ProbeInput & { config: McpServerConfig },
  messages: unknown[],
  secrets: string[],
): Promise<ProbeRpcResult | null> {
  if (input.config.url) return dynamicHeaderHttpRpc(input, messages, secrets)
  if (!input.config.command) return null
  const raw = [
    resolveProjectMcpCommand(input.config.command, input.cwd),
    ...(input.config.args ?? []),
  ]
  const command = input.wrap ? await input.wrap(raw[0]!, raw.slice(1)) : raw
  const bin = command[0]!
  const args = command.slice(1)
  const resolved = isAbsolute(bin) || bin.includes('/') ? bin : (Bun.which(bin) ?? bin)
  return stdioRpc(
    resolved,
    args,
    input.cwd,
    { ...input.env, ...(input.config.env ?? {}) },
    messages,
  )
}

const toolCallMessage = (tool: string) => ({
  jsonrpc: '2.0',
  id: 3,
  method: 'tools/call',
  params: { name: tool, arguments: {} },
})

const initialProbeMessages = () => [
  {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: MCP_SERVER_NAME, version: '0.1.0' },
    },
  },
  { jsonrpc: '2.0', method: 'notifications/initialized' },
  { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
]

export async function probeMcpServer(input: ProbeInput): Promise<McpProbeResult> {
  const started = Date.now()
  const namesSeen = namesSeenAt(input.cwd)
  const secrets = probeSecrets(input.config)
  const fail = (error: string, tool = 'tools/list'): McpProbeResult => ({
    server: input.server,
    tool,
    ok: false,
    error: sanitizeProbeError(error, secrets),
    durationMs: Date.now() - started,
    detail: null,
    namesSeen,
  })
  if (!input.config) return fail(`MCP server '${input.server}' is not in .mcp.json`)
  const initialMessages = initialProbeMessages()
  let rpc: ProbeRpcResult | null
  try {
    rpc = await initialProbeRpc({ ...input, config: input.config }, initialMessages, secrets)
  } catch (error) {
    return fail(String((error as Error)?.message ?? error))
  }
  if (!rpc) return fail(`MCP server '${input.server}' has neither url nor command`)
  if (!rpc.ok) return fail(rpc.error ?? 'MCP probe failed')
  const listed = toolNames(rpc.messages)
  const listError = rpcMessageError(rpc.messages)
  if (listError && !listed.length) return fail(listError)
  const result: McpProbeResult = {
    server: input.server,
    tool: 'tools/list',
    ok: true,
    error: null,
    durationMs: Date.now() - started,
    detail: `listed: ${listed.length} tools`,
    namesSeen,
    listedTools: listed,
  }
  if (!input.probeTool) return result
  const call = toolCallMessage(input.probeTool)
  const stdioArgv = input.config.command
    ? input.wrap
      ? await input.wrap(
          resolveProjectMcpCommand(input.config.command, input.cwd),
          input.config.args ?? [],
        )
      : [resolveProjectMcpCommand(input.config.command, input.cwd), ...(input.config.args ?? [])]
    : null
  let called: ProbeRpcResult
  if (input.config.url) {
    try {
      called = await dynamicHeaderHttpRpc(
        input as typeof input & { config: McpServerConfig },
        [call],
        secrets,
      )
    } catch (error) {
      result.ok = false
      result.error = sanitizeProbeError(String((error as Error)?.message ?? error), secrets)
      return result
    }
  } else {
    called = stdioArgv
      ? await stdioRpc(
          stdioArgv[0]!,
          stdioArgv.slice(1),
          input.cwd,
          { ...input.env, ...(input.config.env ?? {}) },
          [...initialMessages.slice(0, 2), call],
        )
      : { ok: false, messages: [], error: 'no transport' }
  }
  result.tool = input.probeTool
  result.durationMs = Date.now() - started
  if (!called.ok) {
    result.ok = false
    result.error = called.error === null ? null : sanitizeProbeError(called.error, secrets)
    return result
  }
  const callError = rpcMessageError(called.messages)
  if (callError) {
    result.ok = false
    result.error = sanitizeProbeError(callError, secrets)
    return result
  }
  return finishToolCall(result, called.messages, secrets, listed.length, input.probeTool)
}

export function storedMcpProbe(result: McpProbeResult): string {
  return JSON.stringify(result)
}

export function parseMcpProbe(value: string | null | undefined): McpProbeResult | null {
  if (!value) return null
  try {
    const parsed = JSON.parse(value) as McpProbeResult
    if (typeof parsed?.ok !== 'boolean' || typeof parsed.server !== 'string') return null
    if (!Array.isArray(parsed.namesSeen) || typeof parsed.durationMs !== 'number') return null
    if (
      parsed.listedTools !== undefined &&
      (!Array.isArray(parsed.listedTools) ||
        parsed.listedTools.some((name) => typeof name !== 'string'))
    )
      return null
    return parsed
  } catch {
    return null
  }
}

export type McpCallEvidence = { connected: 0 | 1 | null; error: string | null }

/** Orch's probe can disprove reachability, but cannot prove the worker attached the server. */
export function mcpCallEvidence(result: McpProbeResult | null): McpCallEvidence {
  if (!result) return { connected: null, error: 'unverified: no tool call observed' }
  if (!result.ok) return { connected: 0, error: result.error ?? 'MCP probe failed' }
  if (result.tool === 'tools/list') {
    return { connected: null, error: 'unverified: no tool call observed' }
  }
  return {
    connected: null,
    error: `${PLATFORM_SLUG} agent probe ok: ${result.tool}; worker attachment unverified`,
  }
}
