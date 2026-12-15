// concern: settings-machine-declared-mcp
/** Places declared MCP servers and coordinates the interactive harness stores. */

import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { parse as parseToml, stringify as stringifyToml } from '@decimalturn/toml-patch'
import { MCP_SERVER_NAME, PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { McpServerDeclaration } from '../../../shared/mcp-server-resolver.ts'
import { MCP_CHECKOUT_CONFIG_PATHS } from '../git/git-info-exclude.ts'
import type { Project } from '../project/projects.ts'
import { stableMcpServers } from '../setup/setup-mcp.ts'

const MCP_HEADERS_HELPER = `${PLATFORM_SLUG} mcp headers`

export type DeclaredMcpOwner = {
  recordId: string
  spaceId: string | null
  name: string
  policy: DeclaredMcpOwnerPolicy
  declarations: McpServerDeclaration[]
}

export type DeclaredMcpOwnerPolicy = {
  mcpServer?: string
  readerTools?: Record<string, string[]>
  writerTools?: Record<string, string[]>
}

export type DeclaredMcpOwnerInput = Omit<DeclaredMcpOwner, 'recordId' | 'spaceId' | 'policy'> & {
  recordId?: string
  spaceId?: string | null
  policy?: DeclaredMcpOwnerPolicy
}

export type DeclaredMcpProject = DeclaredMcpOwnerInput & Pick<Project, 'path'>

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

function policyToolMap(value: unknown, path: string): Record<string, string[]> | undefined {
  if (value === undefined) return undefined
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new TypeError(`${path} must be a map from server names to tool-name lists`)
  const entries = Object.entries(value)
  if (
    entries.some(
      ([, tools]) => !Array.isArray(tools) || tools.some((tool) => typeof tool !== 'string'),
    )
  )
    throw new TypeError(`${path} must be a map from server names to tool-name lists`)
  return Object.fromEntries(entries) as Record<string, string[]>
}

/** Validate the policy values carried with an MCP declaration owner. */
export function declaredMcpOwnerPolicy(settings: unknown): DeclaredMcpOwnerPolicy {
  const root = settings && typeof settings === 'object' && !Array.isArray(settings) ? settings : {}
  const mcpServer = (root as { mcpServer?: unknown }).mcpServer
  if (mcpServer !== undefined && (typeof mcpServer !== 'string' || !mcpServer.trim()))
    throw new TypeError('mcpServer must be a non-empty string')
  const mcpValue = (root as { mcp?: unknown }).mcp
  if (
    mcpValue !== undefined &&
    (!mcpValue || typeof mcpValue !== 'object' || Array.isArray(mcpValue))
  )
    throw new TypeError('mcp must be an object')
  const mcp = (mcpValue ?? {}) as Record<string, unknown>
  return {
    ...(mcpServer === undefined ? {} : { mcpServer }),
    ...(mcp.reader_tools === undefined
      ? {}
      : { readerTools: policyToolMap(mcp.reader_tools, 'mcp.reader_tools') }),
    ...(mcp.writer_tools === undefined
      ? {}
      : { writerTools: policyToolMap(mcp.writer_tools, 'mcp.writer_tools') }),
  }
}

/** Read register projects into the renderer's declaration shape in one place. */
export function declaredMcpProjectsOf(
  projects: readonly Project[],
  projectSpaces: Readonly<Record<string, string | null>> = {},
): DeclaredMcpProject[] {
  return projects.map((project) => ({
    recordId: project.recordId,
    spaceId: projectSpaces[project.name] ?? null,
    name: project.name,
    path: project.path,
    policy: declaredMcpOwnerPolicy(project.settings),
    declarations: project.settings.mcp?.servers ?? [],
  }))
}

export type DeclaredMcpPlacement = {
  managedNames: string[]
  user: McpServerDeclaration[]
  local: Array<{ path: string; servers: McpServerDeclaration[] }>
  codex: McpServerDeclaration[]
}

export type OwnedDeclaredMcpServer = { owner: DeclaredMcpOwner; server: McpServerDeclaration }

type DeclaredMcpSelectionRefusal = {
  name: string
  detail: string
  blockedServerNames: string[]
}

export type SelectedDeclaredMcpServers = {
  owners: DeclaredMcpOwner[]
  renderable: OwnedDeclaredMcpServer[]
  refused: DeclaredMcpSelectionRefusal[]
}

function ownerLabel(owner: DeclaredMcpOwner): string {
  return `${owner.name} (space ${owner.spaceId ?? 'local'})`
}

function ownerOf(input: DeclaredMcpOwnerInput): DeclaredMcpOwner {
  return {
    ...input,
    recordId: input.recordId ?? `local:${input.name}`,
    spaceId: input.spaceId ?? null,
    policy: input.policy ?? {},
  }
}

/** Select every declaration once for shared placement across harnesses. */
export function selectDeclaredMcpServers(
  inputs: readonly DeclaredMcpOwnerInput[],
): SelectedDeclaredMcpServers {
  const projects = inputs.map(ownerOf)
  const refused: DeclaredMcpSelectionRefusal[] = []
  const declaringProjects = projects.filter(({ declarations }) => declarations.length > 0)
  const duplicateProjectNames = new Set(
    declaringProjects
      .filter(
        (owner, index) =>
          declaringProjects.findIndex((candidate) => candidate.name === owner.name) !== index,
      )
      .map(({ name }) => name),
  )
  for (const name of duplicateProjectNames) {
    const owners = declaringProjects.filter((owner) => owner.name === name)
    refused.push({
      name,
      detail: `project name ${JSON.stringify(name)} is shared by ${owners.map(ownerLabel).join(', ')}; that project's declarations were not rendered`,
      blockedServerNames: [
        ...new Set(owners.flatMap(({ declarations }) => declarations.map(({ name }) => name))),
      ],
    })
  }
  const candidates: OwnedDeclaredMcpServer[] = []
  for (const owner of projects) {
    if (duplicateProjectNames.has(owner.name)) continue
    const { declarations } = owner
    for (const server of declarations) {
      candidates.push({ owner, server })
    }
  }
  const duplicateServerNames = new Set(
    candidates
      .filter(
        ({ server }, index) =>
          candidates.findIndex((candidate) => candidate.server.name === server.name) !== index,
      )
      .map(({ server }) => server.name),
  )
  for (const name of duplicateServerNames) {
    const owners = candidates.filter(({ server }) => server.name === name).map(({ owner }) => owner)
    refused.push({
      name,
      detail: `MCP server ${JSON.stringify(name)} is declared by ${owners.map(ownerLabel).join(', ')}; that server was not rendered`,
      blockedServerNames: [name],
    })
  }
  return {
    owners: [...projects],
    renderable: candidates.filter(({ server }) => !duplicateServerNames.has(server.name)),
    refused,
  }
}

/** Hosted declarations extend the machine register while replacing the same hosted project. */
export function selectMachineDeclaredMcpServers(
  local: readonly DeclaredMcpOwnerInput[],
  hosted: readonly DeclaredMcpOwnerInput[],
): SelectedDeclaredMcpServers {
  const normalizedHosted = hosted.map(ownerOf)
  const normalizedLocal = local.map(ownerOf)
  const hostedIds = new Set(normalizedHosted.map(({ recordId }) => recordId))
  return selectDeclaredMcpServers([
    ...normalizedHosted,
    ...normalizedLocal.filter(({ recordId }) => !hostedIds.has(recordId)),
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
            (owner.recordId === (project.recordId ?? `local:${project.name}`) ||
              isPlatformCheckout(project, platformProject)),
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
    config.mcpServers = mergeManagedServerMap(config.mcpServers, managed, {})
    const rendered = stableJson(config)
    const changed = writeIfChanged(path, rendered, check)
    return [
      {
        target: `MCP claude project ${path}`,
        changed,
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
