// concern: mcp-server-runtime
/** Adapts registered MCP declarations to config-store runtime reads. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { ConfigValueMissingError } from '../../../shared/config-store-read.ts'
import type {
  McpServerDeclaration,
  McpServerResolution,
} from '../../../shared/mcp-server-resolver.ts'
import { resolveMcpServerWithConfigRead } from '../../../shared/mcp-server-resolver.ts'
import { runtimeConfigValueText } from '../config-store/runtime.ts'
import type { Project } from '../project/projects.ts'
import { projects } from '../project/projects.ts'
import {
  assertWorkerMcpHeadersAccess,
  assertWorkerMcpServerAccess,
  type WorkerAccessDependencies,
} from './mcp-worker-access.ts'

export type DeclaredMcpServer = { declaration: McpServerDeclaration; project: string }

export type RuntimeMcpServerResolution =
  | {
      kind: 'resolved'
      project: string
      launch: Extract<McpServerResolution, { kind: 'resolved' }>['launch']
    }
  | Extract<McpServerResolution, { kind: 'refused' }>

export async function runtimeMcpConfigValue(
  path: string,
  project: string,
  read: typeof runtimeConfigValueText = runtimeConfigValueText,
): Promise<string | undefined> {
  try {
    return await read(path, { project })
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

export async function resolveRuntimeMcpServer(
  serverName: string,
  dependencies: {
    declarations?: () => DeclaredMcpServer[]
    read?: (path: string, project: string) => Promise<string | undefined>
    workerAccess?: Partial<WorkerAccessDependencies>
  } = {},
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
  dependencies: {
    declarations?: () => DeclaredMcpServer[]
    read?: (path: string, project: string) => Promise<string | undefined>
    workerAccess?: Partial<WorkerAccessDependencies>
  } = {},
): Promise<RuntimeMcpServerResolution> {
  assertWorkerMcpServerAccess(serverName, dependencies.workerAccess)
  const declared = (dependencies.declarations ?? registeredMcpServers)()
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
    : {
        kind: 'resolved',
        project: selected.project,
        launch: resolution.launch,
      }
}
