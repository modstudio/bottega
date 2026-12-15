// concern: mcp-declared-config
/** Resolves one project's registered MCP declaration into a callable launch config. */

import { type Project, projects, workerGrantedDeclaredServers } from '../project/projects.ts'
import type { McpServerConfig } from './mcp-probe.ts'
import { resolveRuntimeMcpServerTarget } from './mcp-server-runtime.ts'

export type DeclaredMcpConfigResolution =
  | { kind: 'declared'; config: McpServerConfig }
  | { kind: 'refused'; message: string }
  | { kind: 'undeclared' }

/** Resolve a registered server without treating the resolver's unknown-name text as declaration data. */
export async function resolveDeclaredMcpConfig(
  project: Project,
  serverName: string,
  resolveTarget: typeof resolveRuntimeMcpServerTarget = resolveRuntimeMcpServerTarget,
  register: readonly Project[] = projects(),
): Promise<DeclaredMcpConfigResolution> {
  const declared = workerGrantedDeclaredServers(project, register).some(
    ({ declaration }) => declaration.name === serverName,
  )
  if (!declared) return { kind: 'undeclared' }
  const resolution = await resolveTarget(serverName)
  if (resolution.kind === 'refused') return { kind: 'refused', message: resolution.message }
  return resolution.launch.kind === 'http'
    ? {
        kind: 'declared',
        config: {
          name: serverName,
          url: resolution.launch.url,
          headers: resolution.launch.headers,
        },
      }
    : {
        kind: 'declared',
        config: {
          name: serverName,
          command: resolution.launch.command,
          args: resolution.launch.args,
          env: resolution.launch.env,
        },
      }
}
