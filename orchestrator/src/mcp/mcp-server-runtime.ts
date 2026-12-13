// concern: mcp-server-runtime
/** Adapts registered MCP declarations to config-store runtime reads. */

import type {
  McpServerDeclaration,
  McpServerResolution,
} from '../../../shared/mcp-server-resolver.ts'
import { resolveMcpServerWithConfigRead } from '../../../shared/mcp-server-resolver.ts'
import { ConfigValueMissingError, runtimeConfigValueText } from '../config-store/runtime.ts'
import type { Project } from '../project/projects.ts'
import { projects } from '../project/projects.ts'

type DeclaredMcpServer = { declaration: McpServerDeclaration; project: string }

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
  } = {},
): Promise<McpServerResolution> {
  const declared = (dependencies.declarations ?? registeredMcpServers)()
  const selected = declared.find(({ declaration }) => declaration.name === serverName)
  const declarations = declared.map(({ declaration }) => declaration)
  if (!selected)
    return resolveMcpServerWithConfigRead(declarations, serverName, async () => undefined)
  const read =
    dependencies.read ??
    (async (path: string, project: string) => runtimeMcpConfigValue(path, project))
  return resolveMcpServerWithConfigRead(declarations, serverName, (path) =>
    read(path, selected.project),
  )
}
