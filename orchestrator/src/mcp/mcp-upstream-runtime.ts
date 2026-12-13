// concern: mcp-upstream-runtime
/** Shared run-tree and environment scoping for MCP upstream processes. */

import { STATE_HOME_ENV } from '../../../shared/state-directory.ts'

const MCP_UPSTREAM_INHERITED_ENV = ['PATH', 'HOME', 'LANG', 'TMPDIR', 'USER', 'SHELL'] as const

/** Store names the built-in server needs when a worker HOME is run-scoped. */
const MCP_UPSTREAM_STORE_ENV = [
  'BOTTEGA_ORCHESTRATOR_DB',
  'BOTTEGA_HUB_DB',
  STATE_HOME_ENV,
  'XDG_STATE_HOME',
] as const

/** Give an upstream only its declared environment and required inherited variables. */
export function mcpUpstreamEnvironment(
  environment: Record<string, string | undefined>,
  declared: Record<string, string> | undefined,
  builtInPlatformServer = false,
): Record<string, string> {
  const names: readonly string[] = builtInPlatformServer
    ? [...MCP_UPSTREAM_INHERITED_ENV, ...MCP_UPSTREAM_STORE_ENV]
    : MCP_UPSTREAM_INHERITED_ENV
  const inherited = Object.fromEntries(
    names.flatMap((name) => (environment[name] === undefined ? [] : [[name, environment[name]!]])),
  )
  return { ...inherited, ...declared }
}
