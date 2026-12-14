// concern: settings-machine-mcp-retirement
/** Pure decision for retiring project MCP entries launched by the former environment shim. */

import { hasEnvironmentLaunchReference } from '../mcp/mcp-credential-literal.ts'

type JsonObject = Record<string, unknown>

function object(value: unknown): JsonObject {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as JsonObject) : {}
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
