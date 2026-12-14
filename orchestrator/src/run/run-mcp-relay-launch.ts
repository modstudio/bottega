// concern: confined MCP relay launch decision and host adapter
import { type McpRelayLoopback, startMcpRelayLoopback } from '../mcp/mcp-relay.ts'
import type { ProjectMcpSelection } from '../sandbox/project-mcp-scope.ts'
import type { ReadonlySandboxKind } from '../sandbox/sandbox.ts'
import { relayProjectMcpSelection } from './run-mcp-launch-scope.ts'

type RelayLaunchInput = {
  kind: ReadonlySandboxKind
  runId: string
  runToken: string
  projectSelection: ProjectMcpSelection | null
}

export type PreparedMcpRelayLaunch = {
  loopback: McpRelayLoopback | null
  relayAddress?: string
  selection: ProjectMcpSelection | null
}

/** Start and apply the relay only when this launch will actually use srt. */
export async function prepareMcpRelayLaunch(
  input: RelayLaunchInput,
): Promise<PreparedMcpRelayLaunch> {
  if (
    input.kind.sandbox !== 'srt' ||
    !input.projectSelection ||
    Object.keys(input.projectSelection.servers).length === 0
  ) {
    return {
      loopback: null,
      selection: input.projectSelection,
    }
  }
  const relayed = relayProjectMcpSelection(input.projectSelection)
  const loopback = await startMcpRelayLoopback(input.runId, input.runToken, relayed.hostServers)
  return {
    loopback,
    relayAddress: new URL(loopback.url).host,
    selection: relayed.selection,
  }
}

/** Add only the relay address to the already-resolved worker environment. */
export function env(
  environment: Record<string, string>,
  loopback: McpRelayLoopback | null,
): Record<string, string> {
  return {
    ...environment,
    ...(loopback ? { BOTTEGA_MCP_RELAY_URL: loopback.url } : {}),
  }
}

/** Close startup-owned loopbacks when control did not transfer to the live run. */
export async function disposeMcpRelayAfterStartup(
  loopback: McpRelayLoopback | null,
  startupComplete: boolean,
): Promise<void> {
  if (!startupComplete) await loopback?.close()
}
