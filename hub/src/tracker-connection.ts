import type { McpServerResolution } from '../../shared/mcp-server-resolver.ts'
import type { ToolCaller } from '../../shared/tracker-list-scope.ts'
import { type credentials, failureDetail, Mcp, trackerCredentialRefusal } from './mcp.ts'
import { resolveHubMcpServer } from './mcp-server-runtime.ts'
import type { RegisteredProject } from './projects.ts'

export type TrackerConnection = ToolCaller & { close(): Promise<void> }
export type TrackerConnectionDependencies = {
  readCredentials?: typeof credentials
  resolveServer?: (server: string) => Promise<McpServerResolution>
  connect?: (url: string, token: string) => Promise<TrackerConnection>
}

async function trackerAuth(
  project: RegisteredProject,
  dependencies: TrackerConnectionDependencies,
): Promise<{ url: string; token: string }> {
  if (dependencies.readCredentials) {
    const auth = await dependencies.readCredentials(project.name)
    if (!auth) throw new Error(await trackerCredentialRefusal(project.name))
    return auth
  }
  const server = (project.settings as { mcpServer?: string }).mcpServer ?? project.name
  const resolution = await (dependencies.resolveServer ?? resolveHubMcpServer)(server)
  if (resolution.kind === 'refused') throw new Error(resolution.message)
  if (resolution.launch.kind !== 'http')
    throw new Error(`tracker MCP server ${JSON.stringify(server)} is not an HTTP declaration`)
  const auth = resolution.launch.auth
  if (!auth)
    throw new Error(`tracker MCP server ${JSON.stringify(server)} has no bearer from config`)
  const authorization = resolution.launch.headers[auth.header]
  const token = authorization?.slice('Bearer '.length)
  if (!token) throw new Error(`tracker MCP server ${JSON.stringify(server)} has no ${auth.path}`)
  return { url: resolution.launch.url, token }
}

/** Run one tracker operation through the canonical authenticated MCP connection lifecycle. */
export async function withTrackerConnection<T>(
  project: RegisteredProject,
  operation: (client: TrackerConnection) => Promise<T>,
  dependencies: TrackerConnectionDependencies = {},
): Promise<T> {
  const auth = await trackerAuth(project, dependencies)
  let client: TrackerConnection | null = null
  let result!: T
  let operationFailure: unknown
  try {
    client = dependencies.connect
      ? await dependencies.connect(auth.url, auth.token)
      : new Mcp(auth.url, auth.token)
    if (!dependencies.connect) await (client as Mcp).initialize()
    result = await operation(client)
  } catch (error) {
    operationFailure = error
  }
  let closeFailure: unknown
  if (client) {
    try {
      await client.close()
    } catch (error) {
      closeFailure = error
    }
  }
  const failure = operationFailure ?? closeFailure
  if (failure !== undefined) throw new Error(failureDetail(failure, auth.token))
  return result
}
