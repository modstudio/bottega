// concern: mcp-connect
/** Serves one declared MCP server over stdio, optionally applying a project tool policy. */

import {
  type AuthProvider,
  type CallToolResult,
  type ReadResourceResult,
  type Resource,
  type ResourceTemplateType,
  SdkHttpError,
  type ServerCapabilities,
  type Tool,
} from '@modelcontextprotocol/client'
import { Server } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { McpServerDeclaration } from '../../../shared/mcp-server-resolver.ts'
import type { Project } from '../project/projects.ts'
import { projectByName } from '../project/projects.ts'
import { probeSecrets, sanitizeProbeError } from './mcp-probe.ts'
import {
  type ProjectToolPolicy,
  type ReaderToolDecision,
  readerMayCallTool,
  writerMayCallTool,
} from './mcp-reader-policy.ts'
import { readerMcpUpstreamEnvironment, runTreePath } from './mcp-reader-proxy.ts'
import {
  type RuntimeMcpServerResolution,
  resolveRuntimeMcpServerTarget,
  runtimeMcpConfigValue,
} from './mcp-server-runtime.ts'
import {
  type ConnectedMcpToolClient,
  connectMcpToolClient,
  type McpToolListLaunch,
} from './mcp-tool-list.ts'

const MCP_CONNECT_LIST_TIMEOUT_MS = 8_000
const MCP_CONNECT_CALL_TIMEOUT_MS = 2 * 60_000

type McpConnectCapabilities = {
  tools: boolean
  resources: boolean
  unsupported: string[]
}

export type McpConnectUpstream = {
  capabilities: McpConnectCapabilities
  listTools(cursor: string | undefined): Promise<{ tools: Tool[]; nextCursor?: string }>
  callTool(name: string, args: Record<string, unknown>): Promise<CallToolResult>
  listResources(cursor: string | undefined): Promise<{ resources: Resource[]; nextCursor?: string }>
  listResourceTemplates(
    cursor: string | undefined,
  ): Promise<{ resourceTemplates: ResourceTemplateType[]; nextCursor?: string }>
  readResource(uri: string): Promise<ReadResourceResult>
  close(): Promise<void>
}

export type McpConnectProxy = {
  server: Server
  close(): Promise<void>
}

type ToolPolicyFacts = {
  policy: ProjectToolPolicy
  facts: Omit<ReaderToolDecision, 'name' | 'readOnlyHint'>
}

function permitted(tool: Tool, filtered: ToolPolicyFacts | null): boolean {
  if (!filtered) return true
  const decision = {
    ...filtered.facts,
    name: tool.name,
    readOnlyHint: tool.annotations?.readOnlyHint,
  }
  return filtered.policy === 'reader' ? readerMayCallTool(decision) : writerMayCallTool(decision)
}

async function listedTools(
  upstream: McpConnectUpstream,
  filtered: ToolPolicyFacts | null,
): Promise<Tool[]> {
  if (!upstream.capabilities.tools) return []
  const tools: Tool[] = []
  let cursor: string | undefined
  do {
    const page = await upstream.listTools(cursor)
    tools.push(...page.tools.filter((tool) => permitted(tool, filtered)))
    cursor = page.nextCursor
  } while (cursor)
  return tools
}

function refusedToolCall(name: string, policy: ProjectToolPolicy): CallToolResult {
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: `${policy === 'reader' ? 'Reading' : 'Writing'} job may not call tool ${JSON.stringify(name)}.`,
      },
    ],
  }
}

/** Build the downstream server with the upstream's relayed tools and resources. */
export async function createMcpConnectProxy(
  upstream: McpConnectUpstream,
  filtered: ToolPolicyFacts | null = null,
): Promise<McpConnectProxy> {
  const tools = await listedTools(upstream, filtered)
  const allowed = new Set(tools.map(({ name }) => name))
  const capabilities = {
    ...(upstream.capabilities.tools ? { tools: {} } : {}),
    ...(upstream.capabilities.resources ? { resources: {} } : {}),
  }
  const server = new Server(
    { name: `${PLATFORM_SLUG}-mcp-connect`, version: '0.1.0' },
    { capabilities },
  )
  if (upstream.capabilities.tools) {
    server.setRequestHandler('tools/list', async () => ({ tools }))
    server.setRequestHandler('tools/call', async (request) => {
      const { name, arguments: args } = request.params
      if (filtered && !allowed.has(name)) return refusedToolCall(name, filtered.policy)
      return upstream.callTool(name, args ?? {})
    })
  }
  if (upstream.capabilities.resources) {
    server.setRequestHandler('resources/list', async (request) =>
      upstream.listResources(request.params?.cursor),
    )
    server.setRequestHandler('resources/templates/list', async (request) =>
      upstream.listResourceTemplates(request.params?.cursor),
    )
    server.setRequestHandler('resources/read', async (request) =>
      upstream.readResource(request.params.uri),
    )
  }
  return {
    server,
    close: async () => {
      await server.close().catch(() => undefined)
      await upstream.close().catch(() => undefined)
    },
  }
}

function unsupportedCapabilities(capabilities: ServerCapabilities | undefined): string[] {
  if (!capabilities) return []
  const advertised = capabilities as Record<string, unknown>
  return ['prompts', 'sampling', 'elicitation'].filter((name) => advertised[name] !== undefined)
}

function clientUpstream(connected: ConnectedMcpToolClient): McpConnectUpstream {
  const options = (timeout: number) => ({ signal: AbortSignal.timeout(timeout), timeout })
  const capabilities = connected.client.getServerCapabilities()
  return {
    capabilities: {
      tools: capabilities?.tools !== undefined,
      resources: capabilities?.resources !== undefined,
      unsupported: unsupportedCapabilities(capabilities),
    },
    listTools: (cursor) =>
      connected.client.listTools({ cursor }, options(MCP_CONNECT_LIST_TIMEOUT_MS)),
    callTool: (name, args) =>
      connected.client.callTool({ name, arguments: args }, options(MCP_CONNECT_CALL_TIMEOUT_MS)),
    listResources: (cursor) =>
      connected.client.listResources({ cursor }, options(MCP_CONNECT_LIST_TIMEOUT_MS)),
    listResourceTemplates: (cursor) =>
      connected.client.listResourceTemplates({ cursor }, options(MCP_CONNECT_LIST_TIMEOUT_MS)),
    readResource: (uri) =>
      connected.client.readResource({ uri }, options(MCP_CONNECT_CALL_TIMEOUT_MS)),
    close: connected.close,
  }
}

function bearerReference(declaration: McpServerDeclaration): { name: string; path: string } | null {
  if (declaration.kind !== 'http') return null
  const entry = Object.entries(declaration.headers).find(
    ([name, reference]) => name.toLowerCase() === 'authorization' && reference.scheme === 'Bearer',
  )
  return entry ? { name: entry[0], path: entry[1].path } : null
}

function missingConfig(path: string): Error {
  return new Error(`config ${path} is missing; run ${PLATFORM_SLUG} config set ${path}`)
}

function authProvider(
  path: string,
  project: string,
  read: (path: string, project: string) => Promise<string | undefined>,
): AuthProvider {
  const token = async () => (await read(path, project)) ?? Promise.reject(missingConfig(path))
  return {
    token,
    onUnauthorized: async () => {
      await token()
    },
  }
}

function launchForTarget(
  target: Extract<RuntimeMcpServerResolution, { kind: 'resolved' }>,
  cwd: string,
  read: (path: string, project: string) => Promise<string | undefined>,
): { launch: McpToolListLaunch; authPath: string | null } {
  if (target.launch.kind === 'stdio') {
    return {
      launch: {
        command: target.launch.command,
        args: target.launch.args,
        env: target.launch.env,
        cwd,
      },
      authPath: null,
    }
  }
  const bearer = bearerReference(target.declaration)
  const headers = Object.fromEntries(
    Object.entries(target.launch.headers).filter(([name]) => name !== bearer?.name),
  )
  return {
    launch: {
      url: target.launch.url,
      headers,
      ...(bearer ? { authProvider: authProvider(bearer.path, target.project, read) } : {}),
    },
    authPath: bearer?.path ?? null,
  }
}

type McpConnectProject = Pick<Project, 'name' | 'path' | 'settings'>

type McpConnectDependencies = {
  resolveTarget(server: string): Promise<RuntimeMcpServerResolution>
  readConfig(path: string, project: string): Promise<string | undefined>
  projectByName(name: string): McpConnectProject | null
  connect(
    launch: McpToolListLaunch,
    environment: Record<string, string>,
  ): Promise<ConnectedMcpToolClient>
  serve(proxy: McpConnectProxy): void | Promise<void>
  environment: Record<string, string | undefined>
  warn(line: string): void
}

const mcpConnectDependencies: McpConnectDependencies = {
  resolveTarget: resolveRuntimeMcpServerTarget,
  readConfig: (path, project) => runtimeMcpConfigValue(path, project),
  projectByName,
  connect: connectMcpToolClient,
  serve: (proxy) => {
    serveStdio(() => proxy.server)
  },
  environment: process.env,
  warn: (line) => console.error(line),
}

type McpConnectOptions = {
  policy?: string
  project?: string
  tree?: string
}

function commandPolicy(options: McpConnectOptions): ProjectToolPolicy | null {
  const any =
    options.policy !== undefined || options.project !== undefined || options.tree !== undefined
  if (!any) return null
  if (options.policy !== 'reader' && options.policy !== 'writer')
    throw new Error('--policy must be reader or writer')
  if (!options.project) throw new Error('--project is required with --policy')
  if (!options.tree) throw new Error('--tree is required with --policy')
  return options.policy
}

function connectProjects(
  target: Extract<RuntimeMcpServerResolution, { kind: 'resolved' }>,
  options: McpConnectOptions,
  dependencies: McpConnectDependencies,
): { policyProject: McpConnectProject | null; cwd: string } {
  const owner = dependencies.projectByName(target.project)
  if (!owner) throw new Error(`project ${JSON.stringify(target.project)} is not registered`)
  const policyProject = options.project ? dependencies.projectByName(options.project) : null
  if (options.project && !policyProject)
    throw new Error(`project ${JSON.stringify(options.project)} is not registered`)
  const cwd =
    policyProject && options.tree ? runTreePath(options.tree, policyProject.path) : owner.path
  return { policyProject, cwd }
}

async function serveMcpConnect(
  serverName: string,
  options: McpConnectOptions,
  dependencies: McpConnectDependencies,
): Promise<void> {
  const policy = commandPolicy(options)
  const target = await dependencies.resolveTarget(serverName)
  if (target.kind === 'refused') throw new Error(target.message)
  const { policyProject, cwd } = connectProjects(target, options, dependencies)
  const { launch, authPath } = launchForTarget(target, cwd, dependencies.readConfig)
  const environment = readerMcpUpstreamEnvironment(dependencies.environment, undefined)
  const secrets = probeSecrets({ name: serverName, ...launch })
  let connected: ConnectedMcpToolClient
  try {
    connected = await dependencies.connect(launch, environment)
  } catch (error) {
    if (authPath && error instanceof SdkHttpError && error.status === 401)
      throw new Error(
        `authorization from config ${authPath} was rejected; run ${PLATFORM_SLUG} config set ${authPath}`,
      )
    throw new Error(sanitizeProbeError(String((error as Error)?.message ?? error), secrets))
  }
  const upstream = clientUpstream(connected)
  if (upstream.capabilities.unsupported.length)
    dependencies.warn(
      `MCP server ${JSON.stringify(serverName)} advertises capabilities mcp connect does not relay: ${upstream.capabilities.unsupported.join(', ')}`,
    )
  const filtered =
    policy && policyProject
      ? {
          policy,
          facts: {
            server: serverName,
            projectServer: policyProject.settings.mcpServer ?? policyProject.name,
            registeredTools:
              policyProject.settings.mcp?.[policy === 'reader' ? 'reader_tools' : 'writer_tools']?.[
                serverName
              ] ?? [],
          },
        }
      : null
  let proxy: McpConnectProxy
  try {
    proxy = await createMcpConnectProxy(upstream, filtered)
  } catch (error) {
    await connected.close().catch(() => undefined)
    throw new Error(sanitizeProbeError(String((error as Error)?.message ?? error), secrets))
  }
  await dependencies.serve(proxy)
}

type McpConnectCommandDependencies = Partial<McpConnectDependencies> & {
  error?(line: string): void
  setExitCode?(code: number): void
}

/** Thin command boundary that keeps protocol stdout clean and emits one refusal line. */
export async function mcpConnectCommand(
  server: string,
  options: McpConnectOptions = {},
  overrides: McpConnectCommandDependencies = {},
): Promise<void> {
  const dependencies = { ...mcpConnectDependencies, ...overrides }
  const writeError = overrides.error ?? ((line: string) => console.error(line))
  const setExitCode = overrides.setExitCode ?? ((code: number) => (process.exitCode = code))
  try {
    await serveMcpConnect(server, options, dependencies)
  } catch (error) {
    writeError(
      `MCP connect for ${server} could not start: ${String((error as Error)?.message ?? error).replaceAll(/\s+/g, ' ')}`,
    )
    setExitCode(1)
  }
}
