// concern: mcp-commands
/** Owns MCP server entry and configuration presentation. Must not know CLI grammar. */
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { McpServerResolution } from '../../../shared/mcp-server-resolver.ts'
import { processStartTime } from '../../../shared/process-identity.ts'
import { serveMcpSupervisor } from './mcp-supervisor.ts'

export async function mcpHeadersCommand(
  server: string | undefined,
  presentation: { log(value: string): void },
  dependencies: {
    environment?: Readonly<Record<string, string | undefined>>
    resolve?: (serverName: string) => Promise<McpServerResolution>
    assertServerAccess?: (serverName: string) => void
  } = {},
): Promise<void> {
  const serverName = server ?? (dependencies.environment ?? process.env).CLAUDE_CODE_MCP_SERVER_NAME
  if (!serverName)
    throw new Error(
      `MCP server name is required; pass it to \`${PLATFORM_SLUG} mcp headers <server>\` or set CLAUDE_CODE_MCP_SERVER_NAME`,
    )
  const resolve =
    dependencies.resolve ?? (await import('./mcp-server-runtime.ts')).resolveRuntimeMcpServer
  const assertServerAccess =
    dependencies.assertServerAccess ??
    ((await import('./mcp-worker-access.ts')).assertWorkerMcpServerAccess as (name: string) => void)
  assertServerAccess(serverName)
  const resolution = await resolve(serverName)
  if (resolution.kind === 'refused') throw new Error(resolution.message)
  if (resolution.launch.kind !== 'http')
    throw new Error(`MCP server ${JSON.stringify(serverName)} is stdio and has no HTTP headers`)
  presentation.log(JSON.stringify(resolution.launch.headers))
}

export async function mcpCommand(
  config: boolean,
  verb: string | undefined,
  project: string | undefined,
  binary: string,
  presentation: { log(value: string): void },
): Promise<void> {
  if (verb === 'compat') {
    const { mcpCompatibilityRows } = await import('./mcp-compatibility-record.ts')
    const rows = mcpCompatibilityRows(project)
    if (project && !rows.length) throw new Error(`unknown project "${project}"`)
    presentation.log(
      [
        'harness agent project server listed admitted verdict pattern transport auth last_observation',
        ...rows.map((row) => {
          const observation = row.lastObservation
            ? `run=${row.lastObservation.runId},time=${row.lastObservation.time},mcp_connected=${row.lastObservation.connected ?? 'unknown'}`
            : 'none'
          return [
            row.harness,
            row.agent,
            row.project,
            row.server,
            row.listed ?? 'unknown',
            row.admitted ?? 'unknown',
            row.verdict,
            row.pattern ?? 'any',
            row.transport,
            row.auth,
            observation,
          ].join(' ')
        }),
      ].join('\n'),
    )
  } else if (verb) {
    throw new Error(`unknown mcp verb "${verb}"`)
  } else if (config) {
    const [{ MCP_SERVER_NAME }, { bottegaMcpServerEntry }] = await Promise.all([
      import('../../../shared/brand.ts'),
      import('./mcp-probe.ts'),
    ])
    presentation.log(
      JSON.stringify({ mcpServers: { [MCP_SERVER_NAME]: bottegaMcpServerEntry(binary) } }, null, 2),
    )
  } else {
    const pid = process.ppid
    const startTime = processStartTime(pid)
    await serveMcpSupervisor(startTime ? { pid, startTime } : null)
  }
}
