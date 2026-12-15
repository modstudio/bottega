// concern: mcp-server-runtime
/** Adapts registered MCP declarations to config-store runtime reads. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { ConfigValueMissingError } from '../../../shared/config-store-read.ts'
import type {
  McpServerDeclaration,
  McpServerResolution,
} from '../../../shared/mcp-server-resolver.ts'
import { resolveMcpServerWithConfigRead } from '../../../shared/mcp-server-resolver.ts'
import {
  runtimeConfigValueText,
  runtimeConfigValueTextForProject,
} from '../config-store/runtime.ts'
import { db } from '../database/db.ts'
import type { Project } from '../project/projects.ts'
import { projects } from '../project/projects.ts'
import { cachedProjectSpaces } from '../project-space-cache.ts'
import { currentRecordWriteDecision } from '../record/record-write-authority.ts'
import type { RecordWriteDecision } from '../record/record-write-decision.ts'
import {
  type DeclaredMcpOwner,
  declaredMcpProjectsOf,
  selectMachineDeclaredMcpServers,
} from '../settings/settings-machine-declared-mcp.ts'

export type { DeclaredMcpOwner } from '../settings/settings-machine-declared-mcp.ts'

import { readHostedDeclaredMcpOwners } from '../settings/settings-machine-hosted-mcp.ts'
import {
  assertWorkerMcpHeadersAccess,
  assertWorkerMcpServerAccess,
  type WorkerAccessDependencies,
} from './mcp-worker-access.ts'

export type DeclaredMcpServer = { declaration: McpServerDeclaration; project: string }

type RuntimeDeclaredMcpDependencies = {
  declarations?: () => DeclaredMcpServer[]
  owners?: () => DeclaredMcpOwner[]
  readHosted?: () => Promise<DeclaredMcpOwner[]>
  authority?: () => RecordWriteDecision
  read?: (path: string, project: string) => Promise<string | undefined>
  readOwner?: (path: string, owner: DeclaredMcpOwner) => Promise<string | undefined>
  workerAccess?: Partial<WorkerAccessDependencies>
}

export type RuntimeMcpServerResolution =
  | {
      kind: 'resolved'
      project: string
      owner?: DeclaredMcpOwner
      launch: Extract<McpServerResolution, { kind: 'resolved' }>['launch']
    }
  | Extract<McpServerResolution, { kind: 'refused' }>

export async function runtimeMcpConfigValue(
  path: string,
  project: string | DeclaredMcpOwner,
  read: typeof runtimeConfigValueText = runtimeConfigValueText,
): Promise<string | undefined> {
  try {
    return typeof project === 'string' || project.spaceId === null
      ? await read(path, { project: typeof project === 'string' ? project : project.name })
      : await runtimeConfigValueTextForProject(path, {
          id: project.recordId,
          spaceId: project.spaceId ?? '',
          destinationSpaceId: project.spaceId ?? '',
        })
  } catch (error) {
    if (error instanceof ConfigValueMissingError) return undefined
    throw error
  }
}

export function registeredMcpServers(
  register: readonly Project[] = projects(),
): DeclaredMcpServer[] {
  return register.flatMap((project) =>
    (project.settings.mcp?.servers ?? []).map((declaration) => ({
      declaration,
      project: project.name,
    })),
  )
}

async function runtimeHostedOwners(
  serverName: string,
  local: readonly DeclaredMcpOwner[],
  dependencies: RuntimeDeclaredMcpDependencies,
): Promise<
  { owners: DeclaredMcpOwner[] } | Extract<RuntimeMcpServerResolution, { kind: 'refused' }>
> {
  const localHasName = local.some(({ declarations }) =>
    declarations.some(({ name }) => name === serverName),
  )
  if (localHasName) return { owners: [] }
  const authority = (dependencies.authority ?? currentRecordWriteDecision)()
  if (authority.verdict === 'local-authoritative') return { owners: [] }
  if (authority.verdict === 'refused') return { kind: 'refused', message: authority.refusal }
  try {
    return { owners: await (dependencies.readHosted ?? readHostedDeclaredMcpOwners)() }
  } catch (error) {
    return {
      kind: 'refused',
      message: `hosted MCP declarations could not be read (${error instanceof Error ? error.message : String(error)})`,
    }
  }
}

async function resolveMachineDeclaredMcpServer(
  serverName: string,
  dependencies: RuntimeDeclaredMcpDependencies,
): Promise<RuntimeMcpServerResolution> {
  const localInputs =
    dependencies.owners?.() ??
    declaredMcpProjectsOf(projects(), cachedProjectSpaces(db())).map(
      ({ path: _path, ...owner }) => owner,
    )
  const local = selectMachineDeclaredMcpServers(localInputs, []).owners
  const hosted = await runtimeHostedOwners(serverName, local, dependencies)
  if ('kind' in hosted) return hosted
  const selection = selectMachineDeclaredMcpServers(local, hosted.owners)
  const selectionRefusal = selection.refused.find(({ blockedServerNames }) =>
    blockedServerNames.includes(serverName),
  )
  if (selectionRefusal) return { kind: 'refused', message: selectionRefusal.detail }
  const selected = selection.renderable.find(({ server }) => server.name === serverName)
  const declarations = selection.renderable.map(({ server }) => server)
  if (!selected) {
    const unresolved = await resolveMcpServerWithConfigRead(
      declarations,
      serverName,
      async () => undefined,
    )
    if (unresolved.kind === 'resolved') throw new Error('unselected MCP server resolved')
    return unresolved
  }
  const read =
    dependencies.readOwner ??
    (async (path: string, owner: DeclaredMcpOwner) => runtimeMcpConfigValue(path, owner))
  const resolution = await resolveMcpServerWithConfigRead(declarations, serverName, (path) =>
    read(path, selected.owner),
  )
  return resolution.kind === 'refused'
    ? resolution
    : {
        kind: 'resolved',
        project: selected.owner.name,
        owner: selected.owner,
        launch: resolution.launch,
      }
}

async function resolveInjectedDeclaredMcpServer(
  serverName: string,
  dependencies: RuntimeDeclaredMcpDependencies,
): Promise<RuntimeMcpServerResolution> {
  const declared = dependencies.declarations?.() ?? []
  const matching = declared.filter(({ declaration }) => declaration.name === serverName)
  if (matching.length > 1) {
    const names = [...new Set(matching.map(({ project }) => project))].sort()
    return {
      kind: 'refused',
      message: `MCP server ${JSON.stringify(serverName)} is declared by projects ${names.join(', ')}; use \`${PLATFORM_SLUG} project set <project>\` to give every server a unique name`,
    }
  }
  const selected = matching[0]
  const declarations = declared.map(({ declaration }) => declaration)
  if (!selected) {
    const unresolved = await resolveMcpServerWithConfigRead(
      declarations,
      serverName,
      async () => undefined,
    )
    if (unresolved.kind === 'resolved') throw new Error('unselected MCP server resolved')
    return unresolved
  }
  const read =
    dependencies.read ??
    (async (path: string, project: string) => runtimeMcpConfigValue(path, project))
  const resolution = await resolveMcpServerWithConfigRead(declarations, serverName, (path) =>
    read(path, selected.project),
  )
  return resolution.kind === 'refused'
    ? resolution
    : { kind: 'resolved', project: selected.project, launch: resolution.launch }
}

export async function resolveRuntimeMcpServer(
  serverName: string,
  dependencies: RuntimeDeclaredMcpDependencies = {},
): Promise<McpServerResolution> {
  assertWorkerMcpHeadersAccess(dependencies.workerAccess)
  const resolution = await resolveRuntimeMcpServerTarget(serverName, dependencies)
  return resolution.kind === 'refused'
    ? resolution
    : { kind: 'resolved', launch: resolution.launch }
}

/** Resolve the unique declaration, its config owner, and its launch values together. */
export async function resolveRuntimeMcpServerTarget(
  serverName: string,
  dependencies: RuntimeDeclaredMcpDependencies = {},
): Promise<RuntimeMcpServerResolution> {
  assertWorkerMcpServerAccess(serverName, dependencies.workerAccess)
  return dependencies.declarations
    ? resolveInjectedDeclaredMcpServer(serverName, dependencies)
    : resolveMachineDeclaredMcpServer(serverName, dependencies)
}
