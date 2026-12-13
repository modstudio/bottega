// concern: mcp-reader-proxy
/** Filters one project MCP server down to tools a reading job may call. */

import type { CallToolResult, Tool } from '@modelcontextprotocol/client'
import { Server } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  type Project,
  projectByName,
  retiredProjectByName,
  retiredProjectRefusal,
} from '../project/projects.ts'
import { resolveProjectMcpCommand } from './mcp-command.ts'
import { resolveMcpHeaders } from './mcp-headers-helper.ts'
import {
  bottegaMcpBinary,
  type McpConfigReadResult,
  type McpServerLaunchResolution,
  probeSecrets,
  readMcpConfigResult,
  resolveMcpServerLaunchFromRead,
  sanitizeProbeError,
} from './mcp-probe.ts'
import {
  type ProjectToolPolicy,
  type ReaderToolDecision,
  projectToolPolicyFacts,
  readerMayCallTool,
  refusedToolCall,
  writerMayCallTool,
} from './mcp-reader-policy.ts'
import { connectMcpToolClient, type McpToolListLaunch } from './mcp-tool-list.ts'
import { mcpUpstreamEnvironment, runTreePath } from './mcp-upstream-runtime.ts'

const MCP_PROXY_LIST_TIMEOUT_MS = 8_000
const MCP_PROXY_CALL_TIMEOUT_MS = 2 * 60_000

export type ReaderMcpUpstream = {
  listTools(cursor: string | undefined): Promise<{ tools: Tool[]; nextCursor?: string }>
  callTool(name: string, args: Record<string, unknown>): Promise<CallToolResult>
  close(): Promise<void>
}

export type ReaderMcpProxy = {
  server: Server
  close(): Promise<void>
}

async function permittedTools(
  upstream: ReaderMcpUpstream,
  facts: Omit<ReaderToolDecision, 'name' | 'readOnlyHint'>,
  policy: ProjectToolPolicy,
): Promise<Tool[]> {
  const tools: Tool[] = []
  let cursor: string | undefined
  do {
    const page = await upstream.listTools(cursor)
    tools.push(
      ...page.tools.filter((tool) => {
        const decision = {
          ...facts,
          name: tool.name,
          readOnlyHint: tool.annotations?.readOnlyHint,
        }
        return policy === 'reader' ? readerMayCallTool(decision) : writerMayCallTool(decision)
      }),
    )
    cursor = page.nextCursor
  } while (cursor)
  return tools
}

/** Build the filtering server after exhausting the upstream tool catalogue. */
export async function createReaderMcpProxy(
  upstream: ReaderMcpUpstream,
  facts: Omit<ReaderToolDecision, 'name' | 'readOnlyHint'>,
  policy: ProjectToolPolicy = 'reader',
): Promise<ReaderMcpProxy> {
  const tools = await permittedTools(upstream, facts, policy)
  const permitted = new Set(tools.map((tool) => tool.name))
  const server = new Server(
    { name: 'orch-mcp-reader-proxy', version: '0.1.0' },
    { capabilities: { tools: {} } },
  )
  server.setRequestHandler('tools/list', async () => ({ tools }))
  server.setRequestHandler('tools/call', async (request) => {
    const { name, arguments: args } = request.params
    if (!permitted.has(name)) return refusedToolCall(name, policy)
    return upstream.callTool(name, args ?? {})
  })
  return {
    server,
    close: async () => {
      await server.close().catch(() => undefined)
      await upstream.close().catch(() => undefined)
    },
  }
}

function clientUpstream(
  client: Awaited<ReturnType<typeof connectMcpToolClient>>,
): ReaderMcpUpstream {
  const options = (timeout: number) => ({
    signal: AbortSignal.timeout(timeout),
    timeout,
  })
  return {
    listTools: (cursor) => client.client.listTools({ cursor }, options(MCP_PROXY_LIST_TIMEOUT_MS)),
    callTool: (name, args) =>
      client.client.callTool({ name, arguments: args }, options(MCP_PROXY_CALL_TIMEOUT_MS)),
    close: client.close,
  }
}

type ReaderProxyProject = Pick<Project, 'name' | 'path' | 'settings'>

type ReaderMcpProxyDependencies = {
  projectByName(name: string): ReaderProxyProject | null
  retiredProjectByName(name: string): ReaderProxyProject | null
  readMcpConfigResult(cwd: string): McpConfigReadResult
  connectMcpToolClient: typeof connectMcpToolClient
  resolveMcpHeaders: typeof resolveMcpHeaders
  serveProxy(proxy: ReaderMcpProxy): void | Promise<void>
  environment: Record<string, string | undefined>
}

const readerMcpProxyDependencies: ReaderMcpProxyDependencies = {
  projectByName,
  retiredProjectByName,
  readMcpConfigResult,
  connectMcpToolClient,
  resolveMcpHeaders,
  serveProxy: (proxy) => {
    serveStdio(() => proxy.server)
  },
  environment: process.env,
}

/** How a launch file that could not be read is refused, naming the file and why. */
function unreadableLaunchFileRefusal(result: Extract<McpConfigReadResult, { ok: false }>): string {
  if (result.reason === 'missing') return `MCP configuration is missing at ${result.path}`
  if (result.reason === 'invalid') return `MCP configuration is not valid JSON at ${result.path}`
  return `MCP configuration could not be read at ${result.path}${result.detail ? `: ${result.detail}` : ''}`
}

/**
 * Resolve the upstream through the one resolution the reader selection uses.
 * An absent launch file is no evidence about any name and Bottega's own server
 * is registered at user scope rather than in the tree, so that name still
 * starts the built-in launch; every other name keeps the missing-file refusal.
 * A file that could not be read is reported for every name, the platform's
 * included, instead of being read as an absent one.
 */
function resolvedUpstream(
  result: McpConfigReadResult,
  serverName: string,
): McpServerLaunchResolution {
  const resolved = resolveMcpServerLaunchFromRead(result, serverName, bottegaMcpBinary())
  if (resolved) return resolved
  if (!result.ok) throw new Error(unreadableLaunchFileRefusal(result))
  throw new Error(
    `server ${JSON.stringify(serverName)} is not configured in ${result.path}; add its launch definition there`,
  )
}

/** Resolve credentials in-process, connect upstream, then serve only the filtered tool surface. */
async function serveReaderMcpProxy(
  policy: ProjectToolPolicy,
  projectName: string,
  serverName: string,
  runTree: string,
  dependencies: ReaderMcpProxyDependencies,
): Promise<void> {
  const project = dependencies.projectByName(projectName)
  if (!project) {
    if (dependencies.retiredProjectByName(projectName))
      throw new Error(retiredProjectRefusal(projectName))
    throw new Error(
      `project ${JSON.stringify(projectName)} is not registered; run ${PLATFORM_SLUG} project add <path> --name ${JSON.stringify(projectName)}`,
    )
  }
  const cwd = runTreePath(runTree, project.path)
  const { config, builtIn } = resolvedUpstream(
    dependencies.readMcpConfigResult(project.path),
    serverName,
  )
  const environment = mcpUpstreamEnvironment(dependencies.environment, config.env, builtIn)
  let headers: Record<string, string> | undefined
  try {
    headers = config.url
      ? await dependencies.resolveMcpHeaders(config, project.path, environment)
      : config.headers
  } catch (error) {
    throw new Error(
      sanitizeProbeError(String((error as Error)?.message ?? error), probeSecrets(config)),
    )
  }
  const launch: McpToolListLaunch = {
    ...config,
    command: config.command ? resolveProjectMcpCommand(config.command, cwd) : undefined,
    cwd,
    headers,
  }
  const secrets = probeSecrets({ ...config, headers })
  let connected: Awaited<ReturnType<typeof connectMcpToolClient>>
  try {
    connected = await dependencies.connectMcpToolClient(launch, environment)
  } catch (error) {
    throw new Error(sanitizeProbeError(String((error as Error)?.message ?? error), secrets))
  }
  let proxy: ReaderMcpProxy
  try {
    const filtered = projectToolPolicyFacts(project, serverName, policy)
    proxy = await createReaderMcpProxy(
      clientUpstream(connected),
      filtered.facts,
      filtered.policy,
    )
  } catch (error) {
    await connected.close().catch(() => undefined)
    throw new Error(sanitizeProbeError(String((error as Error)?.message ?? error), secrets))
  }
  await dependencies.serveProxy(proxy)
}

type ReaderMcpProxyCommandDependencies = Partial<ReaderMcpProxyDependencies> & {
  error?(line: string): void
  setExitCode?(code: number): void
}

/** Thin command boundary: one credential-sanitized line and a failing exit status. */
export async function readerMcpProxyCommand(
  policyInput: string,
  project: string,
  server: string,
  runTree: string,
  overrides: ReaderMcpProxyCommandDependencies = {},
): Promise<void> {
  const dependencies = { ...readerMcpProxyDependencies, ...overrides }
  const writeError = overrides.error ?? ((line: string) => console.error(line))
  const setExitCode = overrides.setExitCode ?? ((code: number) => (process.exitCode = code))
  const policy: ProjectToolPolicy | null =
    policyInput === 'reader' || policyInput === 'writer' ? policyInput : null
  try {
    if (!policy)
      throw new Error(
        `policy must be "reader" or "writer", received ${JSON.stringify(policyInput)}`,
      )
    await serveReaderMcpProxy(policy, project, server, runTree, dependencies)
  } catch (error) {
    writeError(
      `MCP ${policyInput} proxy for ${server} could not start: ${String((error as Error)?.message ?? error).replaceAll(/\s+/g, ' ')}`,
    )
    setExitCode(1)
  }
}
