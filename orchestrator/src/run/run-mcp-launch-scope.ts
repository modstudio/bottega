// concern: run-mcp-launch-scope
/** The MCP servers one worker launch attaches, before any harness renders them. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { McpServerDeclaration } from '../../../shared/mcp-server-resolver.ts'
import type { Agent } from '../agent/agents.ts'
import { literalCredentialFindings, literalCredentialLines } from '../mcp/mcp-credential-literal.ts'
import {
  type McpServerConfig,
  mcpConfigAllowlist,
  readMcpConfig,
  readMcpConfigResult,
} from '../mcp/mcp-probe.ts'
import { resolveRuntimeMcpServerTarget } from '../mcp/mcp-server-runtime.ts'
import { type Project, projectAt, projects } from '../project/projects.ts'
import { codexProjectServersFromSelection } from '../sandbox/codex-mcp-scope.ts'
import { projectProxyServers } from '../sandbox/mcp-reader-scope.ts'
import {
  type HeaderMismatchDiagnostic,
  headerMismatchFindings,
  headerMismatchScopeLine,
  mergeMcpSetupHeader,
  PROJECT_MCP_WRITER_TOOLS_ADVICE,
  PROJECT_MCP_WRITER_WITHHELD_REASON,
  type ProjectMcpSelection,
  type ProjectMcpWithheld,
  projectMcpWithheldLine,
  projectMcpWriterRemedy,
  selectProjectMcpServers,
  type WriterProxyDecision,
} from '../sandbox/project-mcp-scope.ts'
import { codexMcpMode } from './run-mcp-mode.ts'
import { grokReaderServersForRun, projectMcpServerName } from './run-worker-home.ts'

const PROJECT_MCP_UNSUPPORTED_WRITER_ADVICE =
  'only codex and grok CLI writers receive proxied project servers; use one of those launches or declare the server without inline credentials'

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
type DeclaredServer = { owner: string; declaration: McpServerDeclaration }

function declaredServersForProject(
  project: Project,
  register: readonly Project[],
): DeclaredServer[] {
  const declared = register.flatMap((owner) =>
    (owner.settings.mcp?.servers ?? []).map((declaration) => ({ owner: owner.name, declaration })),
  )
  if (!project.settings.mcp?.servers?.length && project.name !== PLATFORM_SLUG) return []
  const allowed = project.settings.workerMcpServers
  const primary = project.settings.mcpServer ?? project.name
  return declared.filter(({ owner, declaration }) => {
    const placed =
      project.name === PLATFORM_SLUG || owner === project.name || declaration.sessions === 'all'
    return (
      placed && (!allowed || allowed.includes(declaration.name) || declaration.name === primary)
    )
  })
}

export async function declaredSelection(
  project: Project,
  cwd: string,
  writesJob: boolean,
  register: readonly Project[] = projects(),
  resolveTarget: typeof resolveRuntimeMcpServerTarget = resolveRuntimeMcpServerTarget,
): Promise<{
  selection: ProjectMcpSelection
  codexServers: Record<
    string,
    { command?: string; args?: string[]; cwd?: string; url?: string; http_headers_helper?: string }
  >
} | null> {
  const declared = declaredServersForProject(project, register)
  if (!declared.length) return null
  const policy = writesJob ? 'writer' : 'reader'
  const selected: string[] = []
  const withheld: ProjectMcpWithheld[] = []
  const codexServers: Record<
    string,
    { command?: string; args?: string[]; cwd?: string; url?: string; http_headers_helper?: string }
  > = {}
  for (const { declaration } of declared) {
    if (writesJob && !project.settings.mcp?.writer_tools?.[declaration.name]?.length) {
      withheld.push({
        name: declaration.name,
        reason: PROJECT_MCP_WRITER_WITHHELD_REASON,
        advice: PROJECT_MCP_WRITER_TOOLS_ADVICE.replace('<server>', declaration.name),
        remedy: projectMcpWriterRemedy(project),
      })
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
    if (resolved.launch.kind === 'http') {
      codexServers[declaration.name] = {
        url: resolved.launch.url,
        http_headers_helper: `${PLATFORM_SLUG} mcp headers ${declaration.name}`,
      }
    }
  }
  const servers = projectProxyServers(selected, policy, project.name, cwd)
  for (const name of selected) codexServers[name] ??= servers[name]!
  return { selection: { kind: writesJob ? 'direct' : 'reader', servers, withheld }, codexServers }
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
  declaredCodexServers: Record<
    string,
    { command?: string; args?: string[]; cwd?: string; url?: string; http_headers_helper?: string }
  > | null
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
      selectedDeclared?.selection ??
      launchProjectSelection(
        input.usingMcp,
        input.writesJob,
        config,
        project,
        input.cwd,
        input.hasProjectTree,
        input.writerProxy,
      ),
    declaredCodexServers: selectedDeclared?.codexServers ?? null,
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
}) {
  const harness = input.agent.harness ?? input.agent.name
  const writerProxy = writerProxyRoute(harness, input.transport)
  const {
    config,
    headerMismatches,
    project,
    selection: projectSelection,
    declaredCodexServers,
    declared,
  } = await launchSelectionFacts({
    ...input,
    writerProxy,
  })
  return {
    config,
    headerMismatches,
    codex:
      input.agent.name === 'codex' && input.transport === 'cli' && declaredCodexServers
        ? { servers: declaredCodexServers, withheld: projectSelection?.withheld ?? [] }
        : codexProjectServersFromSelection(projectSelection, input.agent.name, input.transport),
    grok:
      grokReaderServersForRun(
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
        : null),
    projectSelection,
    serverName: projectMcpServerName(input.connection, project),
    allowlist: mcpConfigAllowlist(config),
    credentialLines:
      input.usingMcp && project && !declared
        ? literalCredentialLines(project.name, literalCredentialFindings(config))
        : [],
  }
}
