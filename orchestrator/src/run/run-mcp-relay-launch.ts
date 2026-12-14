// concern: confined MCP relay launch decision and host adapter
import { type McpRelayLoopback, startMcpRelayLoopback } from '../mcp/mcp-relay.ts'
import { type CodexMcpScope, codexProjectServersFromSelection } from '../sandbox/codex-mcp-scope.ts'
import type { ProjectMcpServerEntry } from '../sandbox/mcp-reader-scope.ts'
import type { ProjectMcpSelection } from '../sandbox/project-mcp-scope.ts'
import { selectReadonlySandboxKind } from '../sandbox/sandbox.ts'
import { relayProjectMcpSelection } from './run-mcp-launch-scope.ts'

type RelayLaunchInput = {
  agent: string
  harnessAgent: string
  transport: string
  readsRepo: boolean
  writesRepo: boolean
  worktreePresent: boolean
  projectPresent: boolean
  override?: string
  mcp: boolean
  writingAcp: boolean
  runId: string
  runToken: string
  selection: ProjectMcpSelection | null
  codex: CodexMcpScope | null
  grok: Record<string, ProjectMcpServerEntry> | null
}

export type PreparedMcpRelayLaunch = {
  loopback: McpRelayLoopback | null
  environment: Record<string, string>
  relayAddress?: string
  selection: ProjectMcpSelection | null
  codex: CodexMcpScope | null
  grok: Record<string, ProjectMcpServerEntry> | null
}

/** Start and apply the relay only when this launch will actually use srt. */
export async function prepareMcpRelayLaunch(
  input: RelayLaunchInput,
): Promise<PreparedMcpRelayLaunch> {
  const kind = selectReadonlySandboxKind({
    agent: input.agent,
    readsRepo: input.readsRepo,
    writesRepo: input.writesRepo,
    worktreePresent: input.worktreePresent,
    projectPresent: input.projectPresent,
    override: input.override,
    mcp: input.mcp,
    writingAcp: input.writingAcp,
  })
  if (
    kind.sandbox !== 'srt' ||
    !input.selection ||
    Object.keys(input.selection.servers).length === 0
  ) {
    return {
      loopback: null,
      environment: {},
      selection: input.selection,
      codex: input.codex,
      grok: input.grok,
    }
  }
  const relayed = relayProjectMcpSelection(input.selection)
  const loopback = await startMcpRelayLoopback(input.runId, input.runToken, relayed.hostServers)
  return {
    loopback,
    environment: { BOTTEGA_MCP_RELAY_URL: loopback.url },
    relayAddress: new URL(loopback.url).host,
    selection: relayed.selection,
    codex: codexProjectServersFromSelection(relayed.selection, input.harnessAgent, input.transport),
    grok: input.grok ? relayed.selection.servers : null,
  }
}
