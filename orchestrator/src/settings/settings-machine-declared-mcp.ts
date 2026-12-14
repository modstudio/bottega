// concern: settings-machine-declared-mcp
/** Places declared MCP servers and coordinates the interactive harness stores. */

import {
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { parse as parseToml, stringify as stringifyToml } from '@decimalturn/toml-patch'
import { MCP_SERVER_NAME, PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  type McpServerDeclaration,
  parseMcpServerDeclarations,
} from '../../../shared/mcp-server-resolver.ts'
import type { RecordProject } from '../../../shared/record-project-contract.ts'
import { MCP_CHECKOUT_CONFIG_PATHS } from '../git/git-info-exclude.ts'
import { hasEnvironmentLaunchReference } from '../mcp/mcp-credential-literal.ts'
import type { Project } from '../project/projects.ts'
import { stableMcpServers } from '../setup/setup-mcp.ts'

const MCP_HEADERS_HELPER = `${PLATFORM_SLUG} mcp headers`

export type DeclaredMcpProject = Pick<Project, 'name' | 'path'> & {
  declarations: McpServerDeclaration[]
}

export type DeclaredMcpOwner = Pick<DeclaredMcpProject, 'name' | 'declarations'>

export type HarnessMcpStorePlan = {
  managedNames: string[]
  claude: {
    path: string
    topLevelNames: string[]
    projectNames: Record<string, string[]>
  }
  projectFiles: string[]
  codex: { path: string; names: string[] }
  goose: { path: string; names: string[] }
  checkouts: Array<{
    checkout: string
    harness: 'grok' | 'opencode'
    relative: string
    path: string
    names: string[]
  }>
}

/** Read register projects into the renderer's declaration shape in one place. */
export function declaredMcpProjectsOf(projects: readonly Project[]): DeclaredMcpProject[] {
  return projects.map((project) => ({
    name: project.name,
    path: project.path,
    declarations: project.settings.mcp?.servers ?? [],
  }))
}

/** Validate hosted project declarations at the record-client edge. */
export function declaredMcpOwnersOfHosted(projects: readonly RecordProject[]): DeclaredMcpOwner[] {
  return projects.flatMap((project) => {
    if (project.retiredAt !== null) return []
    const settings = object(project.settings)
    const mcp = object(settings.mcp)
    return [
      {
        name: project.name,
        declarations:
          mcp.servers === undefined ? [] : parseMcpServerDeclarations(mcp.servers),
      },
    ]
  })
}

export type DeclaredMcpPlacement = {
  managedNames: string[]
  user: McpServerDeclaration[]
  local: Array<{ path: string; servers: McpServerDeclaration[] }>
  codex: McpServerDeclaration[]
}

export type OwnedDeclaredMcpServer = { owner: string; server: McpServerDeclaration }

export type SelectedDeclaredMcpServers = { renderable: OwnedDeclaredMcpServer[] }

/** Select every declaration once for shared placement across harnesses. */
export function selectDeclaredMcpServers(
  projects: readonly DeclaredMcpOwner[],
): SelectedDeclaredMcpServers {
  const selected: SelectedDeclaredMcpServers = { renderable: [] }
  for (const { name: owner, declarations } of projects) {
    for (const server of declarations) {
      selected.renderable.push({ owner, server })
    }
  }
  return selected
}

/** Hosted declarations extend the machine register while replacing the same hosted project. */
export function selectMachineDeclaredMcpServers(
  local: readonly DeclaredMcpOwner[],
  hosted: readonly DeclaredMcpOwner[],
): SelectedDeclaredMcpServers {
  const hostedNames = new Set(hosted.map(({ name }) => name))
  return selectDeclaredMcpServers([
    ...hosted,
    ...local.filter(({ name }) => !hostedNames.has(name)),
  ])
}

function isPlatformCheckout(project: DeclaredMcpProject, platformProject: string): boolean {
  return project.name === platformProject
}

/** Decide placement independently of harness stores and config resolution. */
export function declaredMcpPlacement(
  projects: readonly DeclaredMcpProject[],
  platformProject = PLATFORM_SLUG,
  selection = selectDeclaredMcpServers(projects),
): DeclaredMcpPlacement {
  const declared = selection.renderable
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
            (owner === project.name || isPlatformCheckout(project, platformProject)),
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
  refused?: boolean
  skipped?: boolean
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

function declarationEntries(
  servers: readonly McpServerDeclaration[],
  resolved: ReadonlyMap<string, ResolvedServer>,
): JsonObject {
  return Object.fromEntries(
    servers.flatMap((server) => {
      if (server.kind === 'stdio')
        return [
          [
            server.name,
            { type: 'stdio', command: PLATFORM_SLUG, args: ['mcp', 'connect', server.name] },
          ],
        ]
      const target = resolved.get(server.name)
      return target ? Object.entries(httpEntries([target])) : []
    }),
  )
}

function mergeManagedServerMap(
  current: unknown,
  managedNames: ReadonlySet<string>,
  desired: JsonObject,
): JsonObject {
  const retained = Object.fromEntries(
    Object.entries(object(current)).filter(([name]) => !managedNames.has(name)),
  )
  return { ...retained, ...desired }
}

/** Names entries launched through the retired mcp-run shim. */
export function retiredEnvironmentLaunchEntries(servers: unknown): string[] {
  return Object.entries(object(servers)).flatMap(([name, raw]) => {
    const server = object(raw)
    const command =
      typeof server.command === 'string'
        ? [server.command]
        : Array.isArray(server.command)
          ? server.command.filter((value): value is string => typeof value === 'string')
          : []
    const args = Array.isArray(server.args)
      ? server.args.filter((value): value is string => typeof value === 'string')
      : command.slice(1)
    const launch = command.length > 0 ? [command[0]!, ...args] : args
    return launch.some(hasEnvironmentLaunchReference) ? [name] : []
  })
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
  path: string
  placement: DeclaredMcpPlacement
  resolved: ReadonlyMap<string, ResolvedServer>
  check: boolean
}): DeclaredMcpRenderResult {
  const { path } = input
  const root = readJson(path)
  const managed = new Set(input.placement.managedNames)
  root.mcpServers = mergeManagedServerMap(
    root.mcpServers,
    managed,
    declarationEntries(input.placement.user, input.resolved),
  )
  const projects = object(root.projects)
  for (const [path, value] of Object.entries(projects)) {
    const project = object(value)
    project.mcpServers = mergeManagedServerMap(project.mcpServers, managed, {})
    projects[path] = project
  }
  for (const local of input.placement.local) {
    const project = object(projects[local.path])
    project.mcpServers = mergeManagedServerMap(
      project.mcpServers,
      managed,
      declarationEntries(local.servers, input.resolved),
    )
    projects[local.path] = project
  }
  root.projects = projects
  const changed = writeIfChanged(path, stableJson(root), input.check)
  return { target: `MCP claude ${path}`, changed }
}

function removeClaudeProjectShadows(
  paths: readonly string[],
  managedNames: readonly string[],
  check: boolean,
): DeclaredMcpRenderResult[] {
  const managed = new Set(managedNames)
  return paths.flatMap((path) => {
    if (!existsSync(path)) return []
    if (lstatSync(path).isSymbolicLink()) {
      return [
        {
          target: `MCP claude project ${path}`,
          changed: false,
          refused: true,
          detail: `refusing to rewrite symbolic link ${path}`,
        },
      ]
    }
    const config = readJson(path)
    const retired = retiredEnvironmentLaunchEntries(config.mcpServers)
    const retiredNames = new Set(retired)
    config.mcpServers = mergeManagedServerMap(config.mcpServers, managed, {})
    config.mcpServers = Object.fromEntries(
      Object.entries(object(config.mcpServers)).filter(([name]) => !retiredNames.has(name)),
    )
    const rendered = stableJson(config)
    const changed = readFileSync(path, 'utf8') !== rendered
    if (changed && retired.length > 0 && !check) {
      try {
        copyFileSync(path, `${path}.bak-mcp-run`, constants.COPYFILE_EXCL)
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error
      }
    }
    if (changed && !check) writeFileSync(path, rendered, { mode: 0o600 })
    return [
      {
        target: `MCP claude project ${path}`,
        changed,
        ...(retired.length ? { detail: `retired mcp-run entries ${retired.join(', ')}` } : {}),
      },
    ]
  })
}

function codexHome(environment: NodeJS.ProcessEnv): string {
  if (environment.CODEX_HOME) return environment.CODEX_HOME
  if (!environment.HOME) throw new Error('HOME is required to locate the Codex home')
  return join(environment.HOME, '.codex')
}

/** The paths and placements shared by rendering and the harness-store guard. */
export function declaredMcpHarnessStorePlan(
  environment: NodeJS.ProcessEnv,
  placement: DeclaredMcpPlacement,
): HarnessMcpStorePlan {
  const home = environment.HOME
  if (!home) throw new Error('HOME is required to locate the Claude home')
  const checkouts = placement.local.flatMap((local) => {
    const names = [...placement.user, ...local.servers].map(({ name }) => name)
    return MCP_CHECKOUT_CONFIG_PATHS.map((relative) => ({
      checkout: local.path,
      harness: relative.startsWith('.grok') ? ('grok' as const) : ('opencode' as const),
      relative,
      path: join(local.path, relative),
      names,
    }))
  })
  return {
    managedNames: placement.managedNames,
    claude: {
      path: join(home, '.claude.json'),
      topLevelNames: placement.user.map(({ name }) => name),
      projectNames: Object.fromEntries(
        placement.local.map(({ path, servers }) => [path, servers.map(({ name }) => name)]),
      ),
    },
    projectFiles: placement.local.map(({ path }) => join(path, '.mcp.json')),
    codex: {
      path: join(codexHome(environment), 'config.toml'),
      names: placement.codex.map(({ name }) => name),
    },
    goose: {
      path: join(home, '.config', 'goose', 'config.yaml'),
      names: placement.codex.map(({ name }) => name),
    },
    checkouts,
  }
}

function renderCodex(input: {
  path: string
  placement: DeclaredMcpPlacement
  resolved: ReadonlyMap<string, ResolvedServer>
  check: boolean
}): DeclaredMcpRenderResult {
  const { path } = input
  const root = existsSync(path)
    ? (parseToml(readFileSync(path, 'utf8')) as JsonObject)
    : ({} as JsonObject)
  const managed = new Set(input.placement.managedNames)
  const current = object(root.mcp_servers)
  const builtIn = stableMcpServers().find(({ name }) => name === MCP_SERVER_NAME)
  if (!builtIn) throw new Error(`stable MCP server ${MCP_SERVER_NAME} is missing`)
  managed.add(MCP_SERVER_NAME)
  const desired: JsonObject = {}
  for (const server of input.placement.codex) {
    if (server.kind === 'stdio') {
      desired[server.name] = {
        command: PLATFORM_SLUG,
        args: ['mcp', 'connect', server.name],
      }
      continue
    }
    const resolved = input.resolved.get(server.name)
    if (resolved)
      desired[server.name] = { url: resolved.url, http_headers_helper: MCP_HEADERS_HELPER }
  }
  root.mcp_servers = mergeManagedServerMap(current, managed, {
    [MCP_SERVER_NAME]: { command: builtIn.command, args: builtIn.args },
    ...desired,
  })
  const changed = writeIfChanged(path, stringifyToml(root), input.check)
  return { target: `MCP codex ${path}`, changed }
}

export function renderClaudeCodexDeclaredMcp(input: {
  placement: DeclaredMcpPlacement
  stores: HarnessMcpStorePlan
  resolved: ReadonlyMap<string, ResolvedServer>
  installedHarnesses: ReadonlySet<string>
  check: boolean
}): DeclaredMcpRenderResult[] {
  const { placement, stores } = input
  return [
    ...(input.installedHarnesses.has('claude')
      ? [
          renderClaudeUserAndLocal({
            path: stores.claude.path,
            placement,
            resolved: input.resolved,
            check: input.check,
          }),
          ...removeClaudeProjectShadows(stores.projectFiles, stores.managedNames, input.check),
        ]
      : []),
    ...(input.installedHarnesses.has('codex')
      ? [
          renderCodex({
            path: stores.codex.path,
            placement,
            resolved: input.resolved,
            check: input.check,
          }),
        ]
      : []),
  ]
}
