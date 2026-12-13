// concern: settings-machine-declared-mcp
/** Renders declared HTTP MCP servers into the interactive Claude Code and Codex stores. */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parse as parseToml, stringify as stringifyToml } from '@decimalturn/toml-patch'
import { MCP_SERVER_NAME, PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { McpServerDeclaration } from '../../../shared/mcp-server-resolver.ts'
import type { Project } from '../project/projects.ts'
import { stableMcpServers } from '../setup/setup-mcp.ts'

export const MCP_HEADERS_HELPER = `${PLATFORM_SLUG} mcp headers`

export type DeclaredMcpProject = Pick<Project, 'name' | 'path'> & {
  declarations: McpServerDeclaration[]
}

export type DeclaredMcpPlacement = {
  managedNames: string[]
  user: McpServerDeclaration[]
  local: Array<{ path: string; servers: McpServerDeclaration[] }>
  codex: McpServerDeclaration[]
}

/** Decide placement independently of harness stores and config resolution. */
export function declaredMcpPlacement(
  projects: readonly DeclaredMcpProject[],
  platformProject = PLATFORM_SLUG,
): DeclaredMcpPlacement {
  const declared = projects.flatMap(({ name: owner, declarations }) =>
    declarations.filter((server) => server.kind === 'http').map((server) => ({ owner, server })),
  )
  const allSessions = declared.filter(({ server }) => server.sessions === 'all')
  return {
    managedNames: declared.map(({ server }) => server.name),
    user: allSessions.map(({ server }) => server),
    local: projects.map((project) => ({
      path: project.path,
      servers: declared
        .filter(
          ({ owner, server }) =>
            server.sessions === 'project' &&
            (owner === project.name || project.name === platformProject),
        )
        .map(({ server }) => server),
    })),
    codex: declared.map(({ server }) => server),
  }
}

type ResolvedServer = { name: string; url: string }

export type DeclaredMcpRenderResult = {
  target: string
  changed: boolean
  detail?: string
}

type JsonObject = Record<string, unknown>

function object(value: unknown): JsonObject {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as JsonObject) : {}
}

function readJson(path: string): JsonObject {
  if (!existsSync(path)) return {}
  return object(JSON.parse(readFileSync(path, 'utf8')))
}

function stableJson(value: JsonObject): string {
  return `${JSON.stringify(value, null, 2)}\n`
}

function httpEntries(servers: readonly ResolvedServer[]): JsonObject {
  return Object.fromEntries(
    servers.map(({ name, url }) => [
      name,
      { type: 'http', url, headersHelper: MCP_HEADERS_HELPER },
    ]),
  )
}

function managedServerMap(
  current: unknown,
  managedNames: ReadonlySet<string>,
  desired: readonly ResolvedServer[],
): JsonObject {
  const retained = Object.fromEntries(
    Object.entries(object(current)).filter(([name]) => !managedNames.has(name)),
  )
  return { ...retained, ...httpEntries(desired) }
}

function writeIfChanged(path: string, rendered: string, check: boolean): boolean {
  const current = existsSync(path) ? readFileSync(path, 'utf8') : ''
  if (current === rendered) return false
  if (!check) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    writeFileSync(path, rendered, { mode: 0o600 })
  }
  return true
}

function renderClaudeUserAndLocal(input: {
  home: string
  placement: DeclaredMcpPlacement
  resolved: ReadonlyMap<string, ResolvedServer>
  check: boolean
}): DeclaredMcpRenderResult {
  const path = join(input.home, '.claude.json')
  const root = readJson(path)
  const managed = new Set(input.placement.managedNames)
  root.mcpServers = managedServerMap(
    root.mcpServers,
    managed,
    input.placement.user.flatMap((server) => {
      const resolved = input.resolved.get(server.name)
      return resolved ? [resolved] : []
    }),
  )
  const projects = object(root.projects)
  for (const local of input.placement.local) {
    const project = object(projects[local.path])
    project.mcpServers = managedServerMap(
      project.mcpServers,
      managed,
      local.servers.flatMap((server) => {
        const resolved = input.resolved.get(server.name)
        return resolved ? [resolved] : []
      }),
    )
    projects[local.path] = project
  }
  root.projects = projects
  const changed = writeIfChanged(path, stableJson(root), input.check)
  return { target: `MCP claude ${path}`, changed }
}

function removeClaudeProjectShadows(
  placement: DeclaredMcpPlacement,
  check: boolean,
): DeclaredMcpRenderResult[] {
  const managed = new Set(placement.managedNames)
  return placement.local.flatMap(({ path: root }) => {
    const path = join(root, '.mcp.json')
    if (!existsSync(path)) return []
    const config = readJson(path)
    const current = object(config.mcpServers)
    const next = Object.fromEntries(Object.entries(current).filter(([name]) => !managed.has(name)))
    config.mcpServers = next
    const changed = writeIfChanged(path, stableJson(config), check)
    return [{ target: `MCP claude project ${path}`, changed }]
  })
}

function codexHome(environment: NodeJS.ProcessEnv): string {
  if (environment.CODEX_HOME) return environment.CODEX_HOME
  if (!environment.HOME) throw new Error('HOME is required to locate the Codex home')
  return join(environment.HOME, '.codex')
}

function renderCodex(input: {
  environment: NodeJS.ProcessEnv
  placement: DeclaredMcpPlacement
  resolved: ReadonlyMap<string, ResolvedServer>
  check: boolean
}): DeclaredMcpRenderResult {
  const path = join(codexHome(input.environment), 'config.toml')
  const root = existsSync(path)
    ? (parseToml(readFileSync(path, 'utf8')) as JsonObject)
    : ({} as JsonObject)
  const managed = new Set(input.placement.managedNames)
  const current = object(root.mcp_servers)
  const builtIn = stableMcpServers().find(({ name }) => name === MCP_SERVER_NAME)
  if (!builtIn) throw new Error(`stable MCP server ${MCP_SERVER_NAME} is missing`)
  managed.add(MCP_SERVER_NAME)
  const retained = Object.fromEntries(
    Object.entries(current).filter(([name]) => !managed.has(name)),
  )
  const desired = Object.fromEntries(
    input.placement.codex.flatMap((server) => {
      const resolved = input.resolved.get(server.name)
      return resolved
        ? [[server.name, { url: resolved.url, http_headers_helper: MCP_HEADERS_HELPER }]]
        : []
    }),
  )
  root.mcp_servers = {
    ...retained,
    [MCP_SERVER_NAME]: { command: builtIn.command, args: builtIn.args },
    ...desired,
  }
  const changed = writeIfChanged(path, stringifyToml(root), input.check)
  return { target: `MCP codex ${path}`, changed }
}

export function renderDeclaredMcpServers(input: {
  environment: NodeJS.ProcessEnv
  projects: readonly DeclaredMcpProject[]
  resolved: ReadonlyMap<string, ResolvedServer>
  check: boolean
}): DeclaredMcpRenderResult[] {
  const placement = declaredMcpPlacement(input.projects)
  const home = input.environment.HOME
  if (!home) throw new Error('HOME is required to locate the Claude home')
  return [
    renderClaudeUserAndLocal({ home, placement, resolved: input.resolved, check: input.check }),
    ...removeClaudeProjectShadows(placement, input.check),
    renderCodex({
      environment: input.environment,
      placement,
      resolved: input.resolved,
      check: input.check,
    }),
  ]
}
