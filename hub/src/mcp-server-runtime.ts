// concern: hub MCP server runtime
/** Resolves registered MCP declarations through hub's hosted config reader. */

import { PLATFORM_SLUG } from '../../shared/brand.ts'
import { type ConfigClient, configClient } from '../../shared/config-client.ts'
import {
  activeConfigProject,
  createHostedConfigStoreReadDeps,
  createHostedConfigValueOpener,
} from '../../shared/config-store-read.ts'
import {
  type McpServerDeclaration,
  type McpServerResolution,
  resolveMcpServerWithConfigRead,
} from '../../shared/mcp-server-resolver.ts'
import { readRecordSessionTokenAsync } from '../../shared/record-session.ts'
import { hubMcpConfigReader } from './mcp-config-reader.ts'
import { projects, type RegisteredProject } from './projects.ts'

type HubMcpResolverDependencies = {
  readToken(): Promise<string | null>
  hosted(): ConfigClient
  register(): RegisteredProject[]
}

const defaults: HubMcpResolverDependencies = {
  readToken: () => readRecordSessionTokenAsync(),
  hosted: configClient,
  register: projects,
}

/** Return the declaration selected by the hub resolver. */
export function hubMcpServerDeclaration(
  server: string,
  register: readonly RegisteredProject[] = projects(),
): McpServerDeclaration | null {
  return (
    register
      .flatMap(
        (project) =>
          (project.settings as { mcp?: { servers?: McpServerDeclaration[] } }).mcp?.servers ?? [],
      )
      .find(({ name }) => name === server) ?? null
  )
}

/** Resolve one registered declaration and preserve the shared resolver's path-specific refusal. */
export async function resolveHubMcpServer(
  server: string,
  overrides: Partial<HubMcpResolverDependencies> = {},
): Promise<McpServerResolution> {
  const deps = { ...defaults, ...overrides }
  const declarations = deps
    .register()
    .flatMap(
      (project) =>
        (project.settings as { mcp?: { servers?: McpServerDeclaration[] } }).mcp?.servers ?? [],
    )
  const token = await deps.readToken()
  if (!token)
    throw new Error(`record session is missing (sign in with: ${PLATFORM_SLUG} record sign-in)`)
  const hosted = deps.hosted()
  const project = await activeConfigProject(hosted)
  const read = createHostedConfigStoreReadDeps(hosted, token)
  const open = createHostedConfigValueOpener(hosted)
  return resolveMcpServerWithConfigRead(
    declarations,
    server,
    hubMcpConfigReader(read, project, open),
  )
}
