// concern: mcp-connect
/** Serves one declared MCP server over stdio, optionally applying a project tool policy. */

import { homedir } from 'node:os'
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
import { missingMcpConfigMessage } from '../../../shared/mcp-server-resolver.ts'
import { renderRemedyLine } from '../../../shared/refusal.ts'
import type { Project } from '../project/projects.ts'
import { projectByName } from '../project/projects.ts'
import { isProjectRelativeStdioServer } from './mcp-command.ts'
import { sanitizeProbeError } from './mcp-probe.ts'
import {
  type ProjectToolPolicy,
  readerMayCallTool,
  writerMayCallTool,
} from './mcp-reader-policy.ts'
import {
  type DeclaredMcpOwner,
  type RuntimeMcpServerResolution,
  resolveRuntimeMcpServerTarget,
  runtimeMcpConfigValue,
} from './mcp-server-runtime.ts'
import {
  type ConnectedMcpToolClient,
  connectMcpToolClient,
  type McpToolListLaunch,
} from './mcp-tool-list.ts'
import { mcpUpstreamEnvironment } from './mcp-upstream-runtime.ts'
import { assertWorkerMcpConnectPolicy, authorizedMcpPolicyTree } from './mcp-worker-access.ts'

const MCP_CONNECT_LIST_TIMEOUT_MS = 8_000
const MCP_CONNECT_CALL_TIMEOUT_MS = 2 * 60_000

type ResolvedRuntimeMcpServer = Extract<RuntimeMcpServerResolution, { kind: 'resolved' }>

export type ProjectToolPolicyFacts = {
  policy: ProjectToolPolicy
  facts: {
    server: string
    projectServer: string
    registeredTools: readonly string[]
  }
}

/** Assemble register policy facts at the transport boundary that consumes them. */
export function projectToolPolicyFacts(
  project: McpConnectProject,
  server: string,
  policy: ProjectToolPolicy,
): ProjectToolPolicyFacts {
  return {
    policy,
    facts: {
      server,
      projectServer: project.settings.mcpServer ?? project.name,
      registeredTools:
        project.settings.mcp?.[policy === 'reader' ? 'reader_tools' : 'writer_tools']?.[server] ??
        [],
    },
  }
}

function declaredOwnerToolPolicyFacts(
  owner: DeclaredMcpOwner,
  server: string,
  policy: ProjectToolPolicy,
): ProjectToolPolicyFacts {
  return {
    policy,
    facts: {
      server,
      projectServer: owner.policy.mcpServer ?? owner.name,
      registeredTools:
        owner.policy[policy === 'reader' ? 'readerTools' : 'writerTools']?.[server] ?? [],
    },
  }
}

/** Render a policy refusal as an MCP tool result. */
export function refusedToolCall(name: string, policy: ProjectToolPolicy): CallToolResult {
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

function permitted(tool: Tool, filtered: ProjectToolPolicyFacts | null): boolean {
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
  filtered: ProjectToolPolicyFacts | null,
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

/** Build the downstream server with the upstream's relayed tools and resources. */
export async function createMcpConnectProxy(
  upstream: McpConnectUpstream,
  filtered: ProjectToolPolicyFacts | null = null,
  secrets: string[] = [],
): Promise<McpConnectProxy> {
  const resultSecrets = filtered ? secrets : []
  const tools = redactCredentialValues(await listedTools(upstream, filtered), resultSecrets)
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
      return relayRequest(() => upstream.callTool(name, args ?? {}), resultSecrets, secrets)
    })
  }
  if (upstream.capabilities.resources) {
    server.setRequestHandler('resources/list', async (request) =>
      relayRequest(() => upstream.listResources(request.params?.cursor), resultSecrets, secrets),
    )
    server.setRequestHandler('resources/templates/list', async (request) =>
      relayRequest(
        () => upstream.listResourceTemplates(request.params?.cursor),
        resultSecrets,
        secrets,
      ),
    )
    server.setRequestHandler('resources/read', async (request) =>
      relayRequest(() => upstream.readResource(request.params.uri), resultSecrets, secrets),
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

function sanitizedRelayError(error: unknown, secrets: string[]): Error & { data?: string } {
  const message = sanitizeProbeError(String((error as Error)?.message ?? error), secrets)
  const sanitized = new Error(message) as Error & { data?: string }
  if (error && typeof error === 'object' && 'data' in error) {
    const data = (error as { data?: unknown }).data
    const rendered = typeof data === 'string' ? data : JSON.stringify(data)
    if (rendered !== undefined) sanitized.data = sanitizeProbeError(rendered, secrets)
  }
  return sanitized
}

async function relayRequest<T>(
  request: () => Promise<T>,
  resultSecrets: string[],
  rejectionSecrets: string[],
): Promise<T> {
  try {
    return redactCredentialValues(await request(), resultSecrets)
  } catch (error) {
    throw sanitizedRelayError(error, rejectionSecrets)
  }
}

const REDACTED_MCP_CREDENTIAL = '[redacted]'

/** Redact only resolved credential values, recursively, without treating URLs as secrets. */
export function redactCredentialValues<T>(value: T, secrets: readonly string[]): T {
  const credentialValues = secrets.filter((secret) => secret.length >= 8)
  if (!credentialValues.length) return value
  if (typeof value === 'string') {
    return credentialValues.reduce(
      (text, secret) => text.replaceAll(secret, REDACTED_MCP_CREDENTIAL),
      value,
    ) as T
  }
  if (Array.isArray(value)) return value.map((item) => redactCredentialValues(item, secrets)) as T
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, redactCredentialValues(item, secrets)]),
    ) as T
  }
  return value
}

function credentialSecrets(launch: ResolvedRuntimeMcpServer['launch']): string[] {
  const values = launch.kind === 'http' ? Object.values(launch.headers) : Object.values(launch.env)
  return values
    .flatMap((value) => [value, ...value.split(/\s+/)])
    .filter((value) => value.length >= 8)
}

export function unsupportedCapabilities(capabilities: ServerCapabilities | undefined): string[] {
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

function sdkHttpErrorInChain(error: unknown): SdkHttpError | null {
  const seen = new Set<unknown>()
  let current = error
  while (current && !seen.has(current)) {
    if (current instanceof SdkHttpError) return current
    seen.add(current)
    current = (current as { cause?: unknown }).cause
  }
  return null
}

function rejectedAuthorizationPaths(
  error: unknown,
  authPath: string | null,
  secretPaths: readonly string[],
): string[] {
  if (sdkHttpErrorInChain(error)?.status !== 401) return []
  return [...new Set([...(authPath ? [authPath] : []), ...secretPaths])]
}

function refusedConnection(error: unknown): boolean {
  const seen = new Set<unknown>()
  let current = error
  while (current && !seen.has(current)) {
    seen.add(current)
    if ((current as { code?: unknown }).code === 'ECONNREFUSED') return true
    current = (current as { cause?: unknown }).cause
  }
  return false
}

function loopbackUrl(url: string): boolean {
  const hostname = new URL(url).hostname
  return hostname === 'localhost' || hostname === '127.0.0.1'
}

function rejectedAuthorizationError(error: unknown, paths: readonly string[]): Error | null {
  const rejectedPaths = rejectedAuthorizationPaths(error, null, paths)
  if (!rejectedPaths.length) return null
  const named = rejectedPaths.join(', ')
  const remedy = rejectedPaths.map((path) => `${PLATFORM_SLUG} config set ${path}`).join(' or ')
  return new Error(
    `authorization from config ${rejectedPaths.length === 1 ? named : `paths ${named}`} was rejected; run ${remedy}`,
  )
}

function authProvider(
  path: string,
  owner: string | DeclaredMcpOwner,
  read: (path: string, owner: string | DeclaredMcpOwner) => Promise<string | undefined>,
  secrets: string[],
): AuthProvider {
  const token = async () => {
    const value = await read(path, owner)
    if (value === undefined) throw new Error(missingMcpConfigMessage(path))
    if (value) secrets.push(value)
    return value
  }
  return {
    token,
    onUnauthorized: async () => {
      await token()
    },
  }
}

function launchForTarget(
  target: ResolvedRuntimeMcpServer,
  cwd: string | undefined,
  read: (path: string, owner: string | DeclaredMcpOwner) => Promise<string | undefined>,
  secrets: string[],
): { launch: McpToolListLaunch; authPath: string | null; secretPaths: string[] } {
  if (target.launch.kind === 'stdio') {
    return {
      launch: {
        command: target.launch.command,
        args: target.launch.args,
        env: target.launch.env,
        cwd,
      },
      authPath: null,
      secretPaths: [],
    }
  }
  const bearer = target.launch.auth
  const headers = Object.fromEntries(
    Object.entries(target.launch.headers).filter(([name]) => name !== bearer?.header),
  )
  return {
    launch: {
      url: target.launch.url,
      headers,
      ...(bearer
        ? { authProvider: authProvider(bearer.path, target.owner ?? target.project, read, secrets) }
        : {}),
    },
    authPath: bearer?.path ?? null,
    secretPaths: target.launch.secretPaths,
  }
}

type McpConnectProject = Pick<Project, 'name' | 'path' | 'settings'> & {
  recordId?: Project['recordId']
}

type McpConnectServeHandle = { close(): Promise<void> }

type McpConnectDependencies = {
  resolveTarget(server: string): Promise<RuntimeMcpServerResolution>
  readConfig(path: string, owner: string | DeclaredMcpOwner): Promise<string | undefined>
  projectByName(name: string): McpConnectProject | null
  connect(
    launch: McpToolListLaunch,
    environment: Record<string, string>,
  ): Promise<ConnectedMcpToolClient>
  serve(proxy: McpConnectProxy, onClose: () => void): McpConnectServeHandle
  environment: Record<string, string | undefined>
  authorizePolicy(
    policy: ProjectToolPolicy | null,
    environment: Record<string, string | undefined>,
    tree?: string,
  ): void
  warn(line: string): void
  authorizeTree(tree: string, project: string): string
  homeDirectory(): string
}

const mcpConnectDependencies: McpConnectDependencies = {
  resolveTarget: resolveRuntimeMcpServerTarget,
  readConfig: (path, project) => runtimeMcpConfigValue(path, project),
  projectByName,
  connect: connectMcpToolClient,
  serve: (proxy, onClose) => {
    proxy.server.onclose = onClose
    return serveStdio(() => proxy.server)
  },
  environment: process.env,
  authorizePolicy: (policy, environment, tree) =>
    void assertWorkerMcpConnectPolicy(policy, tree, { environment }),
  warn: (line) => console.error(line),
  authorizeTree: authorizedMcpPolicyTree,
  homeDirectory: homedir,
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
  return options.policy
}

export type ConnectLaunchPlan = { cwd: string | undefined } | { refusal: string }

/** Decide the launch directory after register and policy lookups have gathered their facts. */
export function connectLaunchPlan(input: {
  registeredOwnerPath: string | null
  policyTree: string | null
  launchKind: 'http' | 'stdio'
  projectRelative: boolean
  homeDirectory: string
  ownerName: string
  serverName: string
}): ConnectLaunchPlan {
  if (input.policyTree) return { cwd: input.policyTree }
  if (input.registeredOwnerPath) return { cwd: input.registeredOwnerPath }
  if (input.launchKind === 'http') return { cwd: undefined }
  if (input.projectRelative)
    return {
      refusal: `project ${input.ownerName} is not registered on this machine; its server ${input.serverName} runs a project-relative command; ${renderRemedyLine({ kind: 'command', argv: [PLATFORM_SLUG, 'project', 'add', '<path>', '--name', input.ownerName] })}`,
    }
  return { cwd: input.homeDirectory }
}

function matchingRegisteredOwner(
  target: ResolvedRuntimeMcpServer,
  candidate: McpConnectProject | null,
): McpConnectProject | null {
  if (!candidate) return null
  return !target.owner || candidate.recordId === target.owner.recordId ? candidate : null
}

type ConnectPolicySelection = {
  project: McpConnectProject | null
  hostedOwner: DeclaredMcpOwner | null
}

function connectPolicySelection(
  target: ResolvedRuntimeMcpServer,
  projectName: string | undefined,
  candidate: McpConnectProject | null,
): ConnectPolicySelection {
  if (!projectName || projectName !== target.owner?.name)
    return { project: candidate, hostedOwner: null }
  const project = matchingRegisteredOwner(target, candidate)
  return { project, hostedOwner: project ? null : target.owner }
}

function connectPolicyFacts(
  policy: ProjectToolPolicy | null,
  serverName: string,
  selection: ConnectPolicySelection,
): ProjectToolPolicyFacts | null {
  if (!policy) return null
  if (selection.project) return projectToolPolicyFacts(selection.project, serverName, policy)
  if (selection.hostedOwner)
    return declaredOwnerToolPolicyFacts(selection.hostedOwner, serverName, policy)
  return null
}

function connectProjects(
  serverName: string,
  target: ResolvedRuntimeMcpServer,
  policy: ProjectToolPolicy | null,
  options: McpConnectOptions,
  dependencies: McpConnectDependencies,
): { filtered: ProjectToolPolicyFacts | null; cwd: string | undefined } {
  const owner = matchingRegisteredOwner(target, dependencies.projectByName(target.project))
  const policyCandidate = options.project ? dependencies.projectByName(options.project) : null
  const policySelection = connectPolicySelection(target, options.project, policyCandidate)
  if (options.project && !policySelection.project && !policySelection.hostedOwner)
    throw new Error(`project ${JSON.stringify(options.project)} is not registered`)
  if (options.tree && policySelection.hostedOwner)
    throw new Error(
      `--tree requires project ${policySelection.hostedOwner.name} to be registered on this machine; ${renderRemedyLine({ kind: 'command', argv: [PLATFORM_SLUG, 'project', 'add', '<path>', '--name', policySelection.hostedOwner.name] })}`,
    )
  const policyTree =
    policySelection.project && options.tree
      ? dependencies.authorizeTree(options.tree, policySelection.project.name)
      : null
  const plan = connectLaunchPlan({
    registeredOwnerPath: owner?.path ?? null,
    policyTree,
    launchKind: target.launch.kind,
    projectRelative: target.launch.kind === 'stdio' && isProjectRelativeStdioServer(target.launch),
    homeDirectory: dependencies.homeDirectory(),
    ownerName: target.project,
    serverName,
  })
  if ('refusal' in plan) throw new Error(plan.refusal)
  return { filtered: connectPolicyFacts(policy, serverName, policySelection), cwd: plan.cwd }
}

async function serveMcpConnect(
  serverName: string,
  options: McpConnectOptions,
  dependencies: McpConnectDependencies,
): Promise<void> {
  const policy = commandPolicy(options)
  dependencies.authorizePolicy(policy, dependencies.environment, options.tree)
  const target = await dependencies.resolveTarget(serverName)
  if (target.kind === 'refused') throw new Error(target.message)
  const { filtered, cwd } = connectProjects(serverName, target, policy, options, dependencies)
  const secrets = credentialSecrets(target.launch)
  if (policy && target.launch.kind === 'stdio' && isProjectRelativeStdioServer(target.launch))
    throw new Error(
      `declared stdio server ${JSON.stringify(serverName)} may not use a project-relative command with --policy`,
    )
  const { launch, authPath, secretPaths } = launchForTarget(
    target,
    cwd,
    dependencies.readConfig,
    secrets,
  )
  const environment = mcpUpstreamEnvironment(dependencies.environment, undefined)
  let connected: ConnectedMcpToolClient
  try {
    connected = await dependencies.connect(launch, environment)
  } catch (error) {
    const rejection = rejectedAuthorizationError(error, [
      ...(authPath ? [authPath] : []),
      ...secretPaths,
    ])
    if (rejection) throw rejection
    if (target.launch.kind === 'http' && loopbackUrl(target.launch.url) && refusedConnection(error))
      throw new Error(`${serverName} is not running at ${target.launch.url}`)
    throw new Error(sanitizeProbeError(String((error as Error)?.message ?? error), secrets))
  }
  const upstream = clientUpstream(connected)
  if (upstream.capabilities.unsupported.length)
    dependencies.warn(
      `MCP server ${JSON.stringify(serverName)} advertises capabilities mcp connect does not relay: ${upstream.capabilities.unsupported.join(', ')}`,
    )
  let proxy: McpConnectProxy
  try {
    proxy = await createMcpConnectProxy(upstream, filtered, secrets)
  } catch (error) {
    await connected.close().catch(() => undefined)
    throw new Error(sanitizeProbeError(String((error as Error)?.message ?? error), secrets))
  }
  let handle: McpConnectServeHandle | undefined
  let closing: Promise<void> | undefined
  const close = () =>
    (closing ??= (async () => {
      await proxy.close()
      await handle?.close().catch(() => undefined)
    })())
  try {
    handle = dependencies.serve(proxy, () => void close())
  } catch (error) {
    await close()
    throw new Error(sanitizeProbeError(String((error as Error)?.message ?? error), secrets))
  }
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
