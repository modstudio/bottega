// concern: run-mcp-launch-scope
/** The MCP servers one worker launch attaches, before any harness renders them. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { Agent } from '../agent/agents.ts'
import { literalCredentialFindings, literalCredentialLines } from '../mcp/mcp-credential-literal.ts'
import {
  type McpServerConfig,
  mcpConfigAllowlist,
  readMcpConfig,
  readMcpConfigResult,
} from '../mcp/mcp-probe.ts'
import { resolveRuntimeMcpServerTarget } from '../mcp/mcp-server-runtime.ts'
import {
  type Project,
  projectAt,
  projects,
  workerGrantedDeclaredServers,
} from '../project/projects.ts'
import { type CodexMcpScope, codexProjectServersFromSelection } from '../sandbox/codex-mcp-scope.ts'
import { type ProjectMcpServerEntry, projectProxyServers } from '../sandbox/mcp-reader-scope.ts'
import {
  type HeaderMismatchDiagnostic,
  headerMismatchFindings,
  headerMismatchScopeLine,
  mergeMcpSetupHeader,
  PROJECT_MCP_WRITER_TOOLS_ADVICE,
  type ProjectMcpSelection,
  type ProjectMcpWithheld,
  projectMcpWithheldLine,
  selectProjectMcpServers,
  type WriterProxyDecision,
  writerWithheld,
} from '../sandbox/project-mcp-scope.ts'
import { codexMcpMode } from './run-mcp-mode.ts'
import {
  grokReaderServersForRun,
  projectMcpServerName,
  type WorkerMcpLaunch,
} from './run-worker-home.ts'

const PROJECT_MCP_UNSUPPORTED_WRITER_ADVICE =
  'only codex and grok CLI writers, and ACP sessions, receive proxied project servers; use one of those launches or declare the server without inline credentials'

/** Resolve harness and transport facts into the sandbox's writer-proxy decision. */
export function writerProxyRoute(harness: string, transport: string): WriterProxyDecision {
  if ((transport === 'cli' && (harness === 'codex' || harness === 'grok')) || transport === 'acp') {
    return { kind: 'proxy' }
  }
  return { kind: 'withhold', advice: PROJECT_MCP_UNSUPPORTED_WRITER_ADVICE }
}

/** Decide one launch's project MCP selection from an already-read tree, register and job shape. */
function launchProjectSelection(
  usingMcp: boolean,
  writesJob: boolean,
  config: Record<string, McpServerConfig>,
  project: Project | null,
  cwd: string,
  hasProjectTree: boolean,
  writerProxy: WriterProxyDecision,
): ProjectMcpSelection | null {
  return selectProjectMcpServers(
    codexMcpMode(usingMcp, writesJob),
    config,
    project,
    cwd,
    hasProjectTree,
    writerProxy,
  )
}

/**
 * Read the tree and the register once, then decide one launch's project MCP
 * selection. Every caller shares this one read-and-decide path.
 */
export async function declaredSelection(
  project: Project,
  cwd: string,
  writesJob: boolean,
  register: readonly Project[] = projects(),
  resolveTarget: typeof resolveRuntimeMcpServerTarget = resolveRuntimeMcpServerTarget,
): Promise<ProjectMcpSelection | null> {
  const declared = workerGrantedDeclaredServers(project, register)
  if (!declared.length) return null
  const policy = writesJob ? 'writer' : 'reader'
  const selected: string[] = []
  const withheld: ProjectMcpWithheld[] = []
  for (const { declaration } of declared) {
    if (writesJob && !project.settings.mcp?.writer_tools?.[declaration.name]?.length) {
      withheld.push(
        writerWithheld(
          declaration.name,
          project,
          PROJECT_MCP_WRITER_TOOLS_ADVICE.replace('<server>', declaration.name),
        ),
      )
      continue
    }
    const resolved = await resolveTarget(declaration.name)
    if (resolved.kind === 'refused') {
      withheld.push({
        name: declaration.name,
        reason: resolved.message,
        advice: resolved.path ? `run ${PLATFORM_SLUG} config set ${resolved.path}` : undefined,
      })
      continue
    }
    selected.push(declaration.name)
  }
  const servers = projectProxyServers(selected, policy, project.name, cwd)
  return { kind: writesJob ? 'direct' : 'reader', servers, withheld }
}

async function launchSelectionFacts(input: {
  usingMcp: boolean
  writesJob: boolean
  hasProjectTree: boolean
  callerCwd: string
  cwd: string
  writerProxy: WriterProxyDecision
}): Promise<{
  config: Record<string, McpServerConfig>
  headerMismatches: HeaderMismatchDiagnostic[]
  project: Project | null
  selection: ProjectMcpSelection | null
  declared: boolean
}> {
  const config = readMcpConfig(input.cwd)
  const project = projectAt(input.callerCwd)
  const selectedDeclared =
    input.usingMcp && project ? await declaredSelection(project, input.cwd, input.writesJob) : null
  const checkoutRead =
    input.usingMcp && project && !selectedDeclared && project.path !== input.cwd
      ? readMcpConfigResult(project.path)
      : null
  const headerMismatches: HeaderMismatchDiagnostic[] =
    checkoutRead?.ok === true
      ? headerMismatchFindings(config, checkoutRead.config)
      : checkoutRead && checkoutRead.reason !== 'missing'
        ? [
            {
              checkoutConfigPath: checkoutRead.path,
              reason: checkoutRead.reason,
              remedy: `fix or remove ${checkoutRead.path}, then rerun`,
            },
          ]
        : []
  return {
    config,
    headerMismatches,
    project,
    selection:
      selectedDeclared ??
      launchProjectSelection(
        input.usingMcp,
        input.writesJob,
        config,
        project,
        input.cwd,
        input.hasProjectTree,
        input.writerProxy,
      ),
    declared: Boolean(selectedDeclared),
  }
}

/** Decide one launch's project MCP selection alone, reading the tree and the register itself. */
export async function workerMcpLaunchSelection(input: {
  usingMcp: boolean
  writesJob: boolean
  hasProjectTree: boolean
  callerCwd: string
  cwd: string
  writerProxy: WriterProxyDecision
}): Promise<ProjectMcpSelection | null> {
  return (await launchSelectionFacts(input)).selection
}

/**
 * The project selection a launch attaches. A run whose MCP connection was
 * downgraded after the selection was decided attaches none, so a stale
 * selection never reaches a harness that renders it without re-gating.
 */
export function projectSelectionForLaunch(
  usingMcp: boolean,
  selection: ProjectMcpSelection | null,
): ProjectMcpSelection | null {
  return usingMcp ? selection : null
}

const MCP_RELAY_ENV_VARS = [
  'BOTTEGA_MCP_RELAY_URL',
  'BOTTEGA_RUN_TOKEN',
  'HTTP_PROXY',
  'http_proxy',
  'NO_PROXY',
  'no_proxy',
] as const

export type RelayedProjectMcpSelection = {
  selection: ProjectMcpSelection
  hostServers: Record<string, { command: string; args: string[] }>
}

/** Replace selected host MCP commands with the credential-free in-sandbox relay client. */
export function relayProjectMcpSelection(
  selection: ProjectMcpSelection,
): RelayedProjectMcpSelection {
  const servers: ProjectMcpSelection['servers'] = {}
  const hostServers: Record<string, { command: string; args: string[] }> = {}
  for (const [name, entry] of Object.entries(selection.servers)) {
    const mcpIndex =
      'command' in entry
        ? entry.args.findIndex(
            (value, index) => value === 'mcp' && entry.args[index + 1] === 'connect',
          )
        : -1
    if (!('command' in entry) || mcpIndex < 0 || entry.args[mcpIndex + 2] !== name) {
      servers[name] = entry
      continue
    }
    hostServers[name] = { command: entry.command, args: [...entry.args] }
    servers[name] = {
      command: entry.command,
      args: [...entry.args.slice(0, mcpIndex), 'mcp', 'relay', name],
      env_vars: MCP_RELAY_ENV_VARS,
    }
  }
  return { selection: { ...selection, servers } as ProjectMcpSelection, hostServers }
}

export type WorkerMcpLaunchScope = WorkerMcpLaunch & {
  config: Record<string, McpServerConfig>
  codex: CodexMcpScope | null
  grok: Record<string, ProjectMcpServerEntry> | null
  serverName: string | null
  allowlist: string[]
  credentialLines: string[]
}

/** Apply one relay rewrite without splitting ownership of launch-scope fields. */
export function withRelayedSelection(
  scope: WorkerMcpLaunchScope,
  selection: ProjectMcpSelection | null,
  harnessAgent: string,
  transport: string,
): WorkerMcpLaunchScope {
  return {
    ...scope,
    projectSelection: selection,
    codex: codexProjectServersFromSelection(selection, harnessAgent, transport),
    grok: scope.grok && selection ? selection.servers : null,
  }
}

/**
 * The withheld scope line a launch needs, or null. Only a transport or harness
 * that renders the selection itself can leave a worker without the servers it
 * lacks silently: ACP renders the selection, and Grok CLI rewrites its run
 * home from the reader selection. A Codex CLI run reports its own scope in its
 * setup header, and any other CLI renders no selection at all, so neither gets
 * this line.
 */
export function withheldScopeLine(
  transport: string,
  harness: string,
  selection: ProjectMcpSelection | null,
): string | null {
  if (transport !== 'acp' && harness !== 'grok') return null
  return projectMcpWithheldLine(harness, selection?.withheld ?? [])
}

/** Merge every visible project MCP scope diagnostic into one launch header. */
export function mergeLaunchMcpScopeLines(
  header: string | null,
  transport: string,
  harness: string,
  scope: {
    projectSelection: ProjectMcpSelection | null
    headerMismatches: HeaderMismatchDiagnostic[]
    credentialLines: string[]
  },
): string | null {
  const lines = [
    withheldScopeLine(transport, harness, scope.projectSelection),
    ...scope.headerMismatches.map(headerMismatchScopeLine),
    ...scope.credentialLines,
  ]
  return lines.reduce<string | null>((current, line) => mergeMcpSetupHeader(current, line), header)
}

/** Decide every MCP scope one launch needs from the tree, the register and the job shape. */
export async function workerMcpLaunchScope(input: {
  agent: Agent
  transport: string
  usingMcp: boolean
  writesJob: boolean
  hasProjectTree: boolean
  callerCwd: string
  cwd: string
  connection: { server: string } | null
}): Promise<WorkerMcpLaunchScope> {
  const harness = input.agent.harness ?? input.agent.name
  const writerProxy = writerProxyRoute(harness, input.transport)
  const {
    config,
    headerMismatches,
    project,
    selection: projectSelection,
    declared,
  } = await launchSelectionFacts({
    ...input,
    writerProxy,
  })
  return {
    config,
    headerMismatches,
    codex: codexProjectServersFromSelection(projectSelection, input.agent.name, input.transport),
    grok:
      declared && harness === 'grok'
        ? (projectSelection?.servers ?? null)
        : (grokReaderServersForRun(
            input.agent,
            input.usingMcp,
            input.writesJob,
            config,
            project,
            input.cwd,
            input.hasProjectTree,
          ) ??
          (writerProxy.kind === 'proxy' && harness === 'grok' && input.writesJob
            ? (projectSelection?.servers ?? null)
            : null)),
    projectSelection,
    declared,
    serverName: projectMcpServerName(input.connection, project),
    allowlist: mcpConfigAllowlist(config),
    credentialLines:
      input.usingMcp && project && !declared
        ? literalCredentialLines(project.name, literalCredentialFindings(config))
        : [],
  }
}
