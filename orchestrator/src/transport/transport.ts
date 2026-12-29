import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { assetPath } from '../../../shared/install-root.ts'
import { refusal, renderRefusal } from '../../../shared/refusal.ts'
import type { RequestSettings } from '../agent/goose-provider.ts'
import {
  contractValidationFailures,
  type SchemaValidationResult,
  schemaCompileFailure,
} from '../contract/contract-reply.ts'
import type { FailureKind } from '../failure/failure.ts'
import { classify } from '../failure/failure.ts'
import { job } from '../jobs/jobs.ts'
import type { ProjectMcpSelection } from '../sandbox/project-mcp-scope.ts'
import type { SandboxRuntimeConfig } from '../sandbox/sandbox.ts'
import { setupInstallsHarness } from '../setup/setup-mcp.ts'
import type { AjvValidator } from './ajv-validator.ts'
import { loadAjvValidator } from './ajv-validator-loader.ts'
import type { CodexAskExposure } from './codex-ask-exposure.ts'
import type { QuotaReadings } from './quota-readings.ts'
import type { AgentBilling, VendorUsage } from './vendor-usage.ts'

export {
  EMPTY_VENDOR_USAGE,
  type VendorUsage,
} from './vendor-usage.ts'

/** Task that owns the ACP go/no-go. Named in every refusal. */
export const ACP_PILOT_TASK = 'DEV-352'

/** Jobs eligible for automatic ACP routing. */
export const ACP_PILOT_JOBS = [
  'understand',
  'diagnose',
  'file-question',
  'canon-lookup',
  'verify-claim',
  'summarize',
  'brief',
  'mcp-query',
] as const

const NAMED_ACP_JOBS = ['review-lens', 'review-lens-inline'] as const
const EXPLICIT_ACP_WRITING_JOBS = ['fix', 'implement'] as const

export type AcpPilotJob = (typeof ACP_PILOT_JOBS)[number]

export type TransportName = 'cli' | 'acp'

export type RunTempScope = {
  runtimeDir: string
  directory: string
  environment: Record<string, string>
}

export type TransportPin = {
  pinnedTransport?: TransportName
  transportPinSource?: 'explicit' | 'environment'
}

/**
 * How much of the machine an agent may use.
 *
 * `exec` remains available to non-repository jobs. Repository jobs never use
 * it: their boundary is workspace-write in their own disposable worktree.
 *
 * The case for it is measured rather than argued. Four review runs in a single
 * session reported, unprompted, that they could execute nothing: the Docker
 * socket was denied, PHP was not on the host, a native binding was missing. One
 * downgraded its entire test verdict to "static review" and still found two
 * real defects. `bottega machine blockers` now counts these — nine runs across two
 * projects losing their build to one missing binding — which is what turned it
 * from an anecdote into a decision worth making.
 *
 * The boundary is the JOB. A repository job gets workspace-write in a
 * disposable worktree. A no-repository Codex job gets workspace-write only in
 * its run isolate; other no-repository jobs stay read-only. Isolation is the
 * worktree or run isolate, not a per-project vendor-sandbox knob.
 */
type SandboxLevel = 'read-only' | 'workspace-write' | 'exec'

/**
 * Everything an agent needs to build a command line, for a first turn or a
 * resumed one.
 *
 * `write` is separate from every other flag here because it is the only one
 * that can change the caller's disk. It defaults to false and each agent must
 * opt a sandbox open for it explicitly, so a job that never asked to write
 * cannot acquire the ability by inheriting a flag.
 */
export type ArgvOpts = {
  prompt: string
  out: string
  schema?: string
  mcp?: boolean
  /** Required project MCP server already resolved by dispatch. */
  mcpServer?: string
  /** Credential-free project MCP launch definitions resolved by dispatch. */
  projectServers?: Record<string, { command?: string; args?: string[]; cwd?: string; url?: string }>
  /** Project MCP server names intentionally withheld from a writing worker. */
  withheldProjectServers?: string[]
  /** HOME inherited by the vendor process. */
  home?: string
  /** Grok-only scoped trust for the disposable cwd orchestrator created. */
  trustCwd?: string
  model?: string
  /** Open the sandbox for editing. True for every job that reads a repository. */
  write?: boolean
  /**
   * How much of the machine this run may use.
   *
   * Repository jobs get workspace-write in their disposable worktree. Codex
   * no-repository jobs get workspace-write in their isolate so they can write
   * run artifacts. `exec` remains available when a job passes it explicitly.
   */
  sandbox?: SandboxLevel
  /** Open outbound network in Codex's workspace-write sandbox. */
  sandboxWorkspaceWriteNetworkAccess?: boolean
  /** Exact extra paths made writable inside Codex's workspace-write sandbox. */
  writableRoots?: string[]
  denyReadPaths?: readonly string[]
  /** Command-scoped git configuration enforced inside the worker's shell. */
  gitConfigEnvironment?: Record<string, string>
  /** Tracked-recipe allocation values (BOTTEGA_INDEX, BOTTEGA_PORTS_*, BOTTEGA_ALLOC_*) set inside the worker's shell. */
  recipeEnvironment?: Record<string, string>
  /**
   * The conversation this turn belongs to.
   *
   * On a first turn it is the id we MINTED for an agent that lets us choose one
   * (grok), and absent for an agent that names its own (codex). On a resumed
   * turn it is required and identifies what to resume.
   */
  session?: string
}

export type TransportAgent = {
  name: string
  harness?: string
  baseUrl?: string | null
  requestSettings?: RequestSettings | null
  model?: string
  bin: string
  defaultTransport: TransportName
  billing: AgentBilling
  /** Exact bottega-ask command this agent definition configures, if any. */
  askServerCommand?(environment: Record<string, string>): string[] | null
  argv(opts: ArgvOpts): string[]
  resumeArgv?(opts: ArgvOpts & { session: string }): string[]
  readSession?(ctx: {
    stdout: string
    cwd: string
    prompt: string
    startedAt: number
    home?: string
  }): string | null
  stdin: boolean
  readsOut: boolean
  parseReply?(stdout: string): {
    text: string
    tokens: number | null
    costUsd: number | null
    stopReason?: string | null
    error?: string
  }
}

export type NormalizedEvent =
  | { kind: 'text'; text: string }
  | { kind: 'usage'; tokens: number; costUsd: number | null; per: 'call' | 'turn' }
  | { kind: 'session'; sessionId: string }
  | {
      kind: 'tool'
      phase?: 'start' | 'update'
      toolCallId?: string
      title: string
      status?: string
      toolKind?: string
      server?: string
      target?: string
      input?: string
      result?: string
      error?: string
      locations?: Array<{ path: string }>
    }
  | {
      kind: 'permission'
      title: string
      optionKinds: string[]
      toolKind?: string
      decision: 'allow' | 'reject'
    }
  | { kind: 'elicitation'; message: string }
  | { kind: 'error'; error: string }
  | {
      kind: 'throttled'
      attempt: number
      max: number
      retryDelayMs: number | null
      retryAt: string | null
      httpStatus: 429
    }
  | { kind: 'stop'; reason: string }

type ParsedReply = {
  text: string
  tokens: number | null
  costUsd: number | null
  stopReason?: string | null
  error?: string
}

export type TransportResult = {
  output: string
  stdout: string
  stderr: string
  raw: string
  parsed: ParsedReply | null
  tokens: number | null
  costUsd: number | null
  vendorUsage: VendorUsage
  quotaReadings?: QuotaReadings
  askExposure?: CodexAskExposure
  sessionId: string | null
  stopReason: string | null
  error: string | null
  exitCode: number
  /** POSIX signal name when the child died by signal. */
  signal?: string | null
  pid: number | null
  events: NormalizedEvent[]
  asking: boolean
  failureKind: FailureKind | null
  status: 'ok' | 'asking' | 'failed'
  questions: Array<{
    question: string
    options?: string[]
    recommendation?: string | null
    why: string
  }>
  /** Model the vendor session reports after applying transport configuration. */
  effectiveModel?: string | null
}

export type TransportStartOpts = {
  agent: TransportAgent
  cwd: string
  env: Record<string, string>
  prompt: string
  outPath: string
  session?: string
  schemaPath?: string
  model?: string
  /** Distinguishes an explicit --model from the agent's configured default. */
  modelExplicit?: boolean
  home?: string
  startedAt: number
  write?: boolean
  writingAcp?: boolean
  ask?: import('../events.ts').ConfiguredAsk
  sandbox?: SandboxLevel
  sandboxWorkspaceWriteNetworkAccess?: boolean
  mcp?: boolean
  mcpServer?: string
  projectServers?: ArgvOpts['projectServers']
  withheldProjectServers?: ArgvOpts['withheldProjectServers']
  /** Project MCP servers this run attaches, and how; transports that cannot render them ignore it. */
  projectMcpSelection?: ProjectMcpSelection | null
  trustCwd?: string
  writableRoots?: ArgvOpts['writableRoots']
  denyReadPaths?: ArgvOpts['denyReadPaths']
  gitConfigEnvironment?: ArgvOpts['gitConfigEnvironment']
  recipeEnvironment?: ArgvOpts['recipeEnvironment']
  tempEnvironment?: Record<string, string>
  srt?: { profile: SandboxRuntimeConfig; runtimeDir: string; temporaryDirectory: string }
  /** ACP binary. CLI uses `agent.bin`. */
  bin?: string
  /** First turn vs resumeArgv. Session may exist on a first grok turn too. */
  resume?: boolean
  /** Best-effort run warning recorder owned by the lifecycle adapter. */
  onWarning?: (message: string) => void
}

export function srtScope(
  profile: SandboxRuntimeConfig | null,
  runTemp: Pick<RunTempScope, 'runtimeDir' | 'directory'>,
): TransportStartOpts['srt'] {
  if (!profile) return undefined
  return {
    profile,
    runtimeDir: runTemp.runtimeDir,
    temporaryDirectory: runTemp.directory,
  }
}

export type TransportHandle = {
  pid: number | null
  /** Available once session/new or session/load has returned. */
  effectiveModel?: string | null
  /** ACP capability observed from initialize; absent on transports without ACP. */
  loadSessionAdvertised?: boolean
  kill(sig?: number | string): void
  prompt(text: string): Promise<void>
  events(): AsyncIterable<NormalizedEvent>
  cancel(): Promise<void>
  collect(): Promise<TransportResult>
}

/**
 * How an agent is driven. Policy and capabilities stay on `Agent`; this is
 * the spawn / protocol seam. Default is `cli`. The CLI transport reads
 * `Agent.argv` / `resumeArgv` / `parseReply` / `readSession`.
 */
export type AgentTransport = {
  readonly name: TransportName
  /** Whether prompt() can add context while a turn is already running. */
  readonly canInjectMidTurn: boolean
  /** Read-only prelaunch view of the bottega-ask registration this transport will use. */
  configuredAsk(opts: TransportStartOpts): import('../events.ts').ConfiguredAsk | null
  start(opts: TransportStartOpts): Promise<TransportHandle>
  prompt(handle: TransportHandle, text: string): Promise<void>
  events(handle: TransportHandle): AsyncIterable<NormalizedEvent>
  cancel(handle: TransportHandle): Promise<void>
  resume(opts: TransportStartOpts & { session: string }): Promise<TransportHandle>
}

export type TransportFactory = () => AgentTransport

export class TransportOperationTimeout extends Error {
  readonly operation: string
  readonly timeoutMs: number

  constructor(operation: string, timeoutMs: number) {
    super(`transport operation ${operation} timed out after ${timeoutMs}ms`)
    this.name = 'TransportOperationTimeout'
    this.operation = operation
    this.timeoutMs = timeoutMs
  }
}

/** Bound one transport operation without knowing which caller or run owns it. */
export async function withTransportDeadline<T>(opts: {
  operation: Promise<T>
  operationName: string
  timeoutMs: number
  onTimeout: () => unknown | Promise<unknown>
  schedule?: (callback: () => void, delay: number) => ReturnType<typeof setTimeout>
  unschedule?: (timer: ReturnType<typeof setTimeout>) => void
}): Promise<T> {
  const schedule = opts.schedule ?? setTimeout
  const unschedule = opts.unschedule ?? clearTimeout
  let timer: ReturnType<typeof setTimeout> | null = null
  let deadline: TransportOperationTimeout | null = null
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = schedule(() => {
      deadline = new TransportOperationTimeout(opts.operationName, opts.timeoutMs)
      void Promise.resolve(opts.onTimeout())
        .catch(() => {
          /* the timeout remains the operation's terminal fact */
        })
        .finally(() => reject(deadline))
    }, opts.timeoutMs)
  })
  try {
    return await Promise.race([opts.operation, timeout])
  } catch (error) {
    if (deadline) throw deadline
    throw error
  } finally {
    if (timer !== null) unschedule(timer)
  }
}

const transports = new Map<TransportName, TransportFactory>()

export function registerTransport(name: TransportName, factory: TransportFactory): void {
  transports.set(name, factory)
}

/** Test-only reset for proving the unregistered refusal. */
export function clearRegisteredTransportsForTest(): void {
  transports.clear()
}

export function isAcpPilotJob(name: string): name is AcpPilotJob {
  return (ACP_PILOT_JOBS as readonly string[]).includes(name)
}

function acpJobAllowed(
  jobName: string,
  agentExplicit: boolean,
  mayAutoRouteNamedJob: boolean,
): boolean {
  return (
    isAcpPilotJob(jobName) ||
    ((agentExplicit || mayAutoRouteNamedJob) &&
      (NAMED_ACP_JOBS as readonly string[]).includes(jobName)) ||
    (agentExplicit && (EXPLICIT_ACP_WRITING_JOBS as readonly string[]).includes(jobName))
  )
}

export function resolveTransportName(
  explicit?: string | null,
  env = process.env.BOTTEGA_TRANSPORT,
): TransportName {
  const raw = (explicit ?? env ?? 'cli').trim().toLowerCase()
  if (!raw || raw === 'cli') return 'cli'
  if (raw === 'acp') return 'acp'
  throw new Error(`unknown transport "${raw}"; expected cli or acp`)
}

/** Classify the effective transport pin with the same precedence as transport resolution. */
export function classifyTransportPin(
  explicit?: string | null,
  env = process.env.BOTTEGA_TRANSPORT,
): TransportPin {
  if (explicit !== undefined && explicit !== null) {
    return {
      pinnedTransport: resolveTransportName(explicit, undefined),
      transportPinSource: 'explicit',
    }
  }
  if (env) {
    return {
      pinnedTransport: resolveTransportName(undefined, env),
      transportPinSource: 'environment',
    }
  }
  return {}
}

/** ACP pins to codex when the caller did not name an agent. */
export function selectAgentForTransport(
  transport: TransportName,
  agent?: string,
): string | undefined {
  if (transport === 'acp') return agent ?? 'codex'
  return agent
}

/**
 * Refuse an ACP opt-in that the pilot does not cover.
 *
 * Writing jobs name the pilot task explicitly. Other jobs outside the one
 * complete rule in acpJobAllowed are refused too. Automatic metered-route
 * eligibility is decided by route.ts and supplied here as an input.
 */
export function assertAcpAllowed(
  jobName: string,
  agentName: string | undefined,
  registered?: TransportAgent,
  agentExplicit = false,
  mayAutoRouteNamedJob = false,
): void {
  if (
    agentName &&
    !['codex', 'grok'].includes(agentName) &&
    registered?.defaultTransport !== 'acp'
  ) {
    throw new Error(
      `ACP transport is a ${ACP_PILOT_TASK} pilot and is only available for registered ACP agents`,
    )
  }
  if (acpJobAllowed(jobName, agentExplicit, mayAutoRouteNamedJob)) return
  if (job(jobName).needs.writesRepo) {
    if (!(EXPLICIT_ACP_WRITING_JOBS as readonly string[]).includes(jobName)) {
      throw new Error(
        `ACP transport is a ${ACP_PILOT_TASK} pilot; only fix and implement may run as writing jobs over ACP`,
      )
    }
    throw new Error(
      `ACP transport is a ${ACP_PILOT_TASK} pilot; writing jobs require an agent named with --agent <name>`,
    )
  }
  throw new Error(
    `ACP transport is a ${ACP_PILOT_TASK} pilot; routed jobs: ${ACP_PILOT_JOBS.join(', ')}; ${[...NAMED_ACP_JOBS, ...EXPLICIT_ACP_WRITING_JOBS].join(', ')} require an agent named with --agent`,
  )
}

/** Explain whether an agent can honor a transport pin before failover selects it. */
export function transportPinIneligibility(
  jobName: string,
  agentName: string,
  registered: TransportAgent,
  transport: TransportName,
  agentExplicit = false,
  mayAutoRouteNamedJob = false,
): string | null {
  if (transport === 'cli') {
    return registered.defaultTransport === 'cli'
      ? null
      : `agent ${agentName} uses ${registered.defaultTransport}, not pinned cli transport`
  }
  try {
    assertAcpAllowed(jobName, agentName, registered, agentExplicit, mayAutoRouteNamedJob)
    return null
  } catch (error) {
    return String((error as Error).message ?? error)
  }
}

/**
 * Resolve the Codex ACP helper. This is an external executable, not a Bottega
 * install asset, so it is not routed through assetPath.
 */
export function resolveCodexAcpBin(opts?: {
  env?: Record<string, string | undefined>
  checkoutBin?: string
  exists?: (path: string) => boolean
  which?: (name: string) => string | null
}): string {
  const override = (opts?.env ?? process.env).BOTTEGA_ACP_BIN
  if (override) return override
  const checkoutBin =
    opts?.checkoutBin ?? assetPath('orchestrator', 'node_modules', '.bin', 'codex-acp')
  if (checkoutBin && (opts?.exists ?? existsSync)(checkoutBin)) return checkoutBin
  const found = (opts?.which ?? ((name: string) => Bun.which(name)))('codex-acp')
  if (found) return found
  throw new Error(
    `cannot find a codex-acp executable: ${checkoutBin ? `none at ${checkoutBin} and ` : ''}PATH lookup found nothing; set BOTTEGA_ACP_BIN to its path, or install it so it is on PATH`,
  )
}

type AcpRuntimeGapOptions = {
  ajvResolve?: () => string
  binPath?: string
  binExists?: (path: string) => boolean
  env?: Record<string, string | undefined>
  which?: (name: string) => string | null
  agentName?: string
  agent?: TransportAgent
  platform?: NodeJS.Platform
}

export function resolveAcpLaunchBin(
  agent: Pick<TransportAgent, 'name' | 'harness' | 'bin'>,
  opts?: Parameters<typeof resolveCodexAcpBin>[0],
): string {
  if (agent.name === 'grok' || agent.harness === 'opencode' || agent.harness === 'goose') {
    return agent.bin
  }
  return resolveCodexAcpBin(opts)
}

function resolveAcpRuntimeBin(
  opts: AcpRuntimeGapOptions | undefined,
  agentName: string,
  registered: TransportAgent | undefined,
  which: (name: string) => string | null,
  binExists: (path: string) => boolean,
): string {
  if (opts?.binPath) return opts.binPath
  const agent = registered ?? { name: agentName, bin: agentName }
  const executable = resolveAcpLaunchBin(agent, {
    env: opts?.env,
    exists: binExists,
    which,
  })
  return which(executable) ?? executable
}

function missingAcpExecutableGap(
  agentName: string,
  registered: TransportAgent | undefined,
  platform: NodeJS.Platform,
): string {
  const executable =
    agentName === 'grok'
      ? 'grok'
      : agentName === 'codex'
        ? 'codex-acp'
        : registered
          ? registered.bin
          : 'codex-acp'
  const setupInstalls =
    agentName !== 'codex' &&
    registered?.harness &&
    setupInstallsHarness(registered.harness, platform)
  return renderRefusal(
    refusal(
      'transport.acp-executable-missing',
      `ACP transport is a ${ACP_PILOT_TASK} pilot; the ${executable} executable is not installed`,
      setupInstalls
        ? { kind: 'command', argv: [PLATFORM_SLUG, 'machine', 'setup', 'apply'] }
        : {
            kind: 'edit',
            text:
              registered && agentName !== 'codex'
                ? `install ${registered.bin} so it is on PATH`
                : 'install codex-acp so it is on PATH, or set BOTTEGA_ACP_BIN to its path',
          },
    ),
  )
}

export function acpRuntimeGaps(opts?: AcpRuntimeGapOptions): string | null {
  const ajvResolve =
    opts?.ajvResolve ??
    (() => {
      loadAjvValidator()
      return 'ajv'
    })
  const agentName = opts?.agentName ?? 'codex'
  const registered = opts?.agent
  const which = opts?.which ?? ((name: string) => Bun.which(name))
  const binExists = opts?.binExists ?? existsSync
  try {
    ajvResolve()
  } catch {
    return renderRefusal(
      refusal(
        'transport.acp-ajv-missing',
        `ACP transport is a ${ACP_PILOT_TASK} pilot; ajv is not installed`,
        {
          kind: 'command',
          argv: ['bun', 'install'],
        },
      ),
    )
  }
  let binPath: string
  try {
    binPath = resolveAcpRuntimeBin(opts, agentName, registered, which, binExists)
  } catch {
    return missingAcpExecutableGap(agentName, registered, opts?.platform ?? process.platform)
  }
  if (!binExists(binPath)) {
    return missingAcpExecutableGap(agentName, registered, opts?.platform ?? process.platform)
  }
  return null
}

export function assertAcpReady(agentName = 'codex', agent?: TransportAgent): void {
  const gap = acpRuntimeGaps({ agentName, agent })
  if (gap) throw new Error(gap)
}

export function transportFor(name: TransportName): AgentTransport {
  const factory = transports.get(name)
  if (!factory) {
    throw new Error(
      renderRefusal(
        refusal(
          'transport.adapter-unregistered',
          `refusing transport selection: transport "${name}" is not registered\ninvariant: Entrypoints register the standard transport adapters before selection.`,
          { kind: 'edit', text: 'call registerStandardTransports() before selecting a transport' },
        ),
      ),
    )
  }
  return factory()
}

export function failureKindFromStop(stopReason: string | null, error: string | null): FailureKind {
  if (stopReason === 'max_tokens') return 'truncated'
  if (stopReason === 'refusal') return 'content_refusal'
  if (stopReason === 'cancelled') return 'interrupted'
  if (stopReason === 'timeout') return 'timeout'
  if (stopReason === 'max_turn_requests') return 'context'
  if (stopReason === 'context_window' || stopReason === 'context_limit') return 'context'
  if (stopReason === 'cost_limit') return 'cost'
  if (error) return classify(error)
  return 'other'
}

export function stopErrorMessage(stopReason: string): string {
  if (stopReason === 'max_tokens') return 'response truncated at output ceiling (max_tokens)'
  if (stopReason === 'refusal') return 'the agent refused to continue'
  if (stopReason === 'timeout') return 'no reply within the run bound; the agent was killed'
  if (stopReason === 'cancelled') return 'the turn was cancelled'
  if (stopReason === 'max_turn_requests') return 'the turn exceeded its model-request budget'
  return `ACP stop reason: ${stopReason}`
}

/**
 * Fold a finished turn into orchestrator's three terminal states.
 *
 * A non-end_turn stop is a failure even when the agent already streamed
 * some text — except elicitation, which is asking.
 */
export function outcomeFromTransport(result: {
  asking: boolean
  error: string | null
  exitCode: number
  output: string
  stopReason: string | null
}): { status: 'ok' | 'asking' | 'failed'; failureKind: FailureKind | null } {
  if (result.asking) return { status: 'asking', failureKind: null }
  if (result.stopReason && result.stopReason !== 'end_turn') {
    return {
      status: 'failed',
      failureKind: failureKindFromStop(result.stopReason, result.error),
    }
  }
  if (result.error || result.exitCode !== 0 || !result.output.trim()) {
    return {
      status: 'failed',
      failureKind: failureKindFromStop(result.stopReason, result.error),
    }
  }
  return { status: 'ok', failureKind: null }
}

const READ_PERMISSION_KINDS = new Set(['read', 'search', 'think', 'fetch'])

export function decideAcpPermission(
  toolKind: string | undefined,
  options: Array<{ optionId: string; kind: string }>,
  resolvedLocations?: string[],
  resolvedAdmittedRoots?: string[],
): {
  decision: 'allow' | 'reject'
  outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' }
} {
  const allowRead = READ_PERMISSION_KINDS.has(toolKind ?? '')
  // The roots are the same ones the write handler admits through
  // `acpWriteAdmission`: a writing run's worktree and scratch, a read-only
  // run's scratch alone. An edit is allowed only when every location sits
  // inside one of those roots.
  const allowEdit =
    toolKind === 'edit' &&
    resolvedAdmittedRoots !== undefined &&
    resolvedAdmittedRoots.length > 0 &&
    resolvedLocations !== undefined &&
    resolvedLocations.length > 0 &&
    resolvedLocations.every((path) =>
      resolvedAdmittedRoots.some((root) => pathIsWithinRoot(path, root)),
    )
  if (allowRead || allowEdit) {
    const allow =
      options.find((option) => option.kind === 'allow_once') ??
      (allowRead ? options.find((option) => option.kind === 'allow_always') : undefined)
    if (allow)
      return {
        decision: 'allow',
        outcome: { outcome: 'selected', optionId: allow.optionId },
      }
  }
  const reject =
    options.find((option) => option.kind === 'reject_once') ??
    options.find((option) => option.kind === 'reject_always')
  if (reject)
    return {
      decision: 'reject',
      outcome: { outcome: 'selected', optionId: reject.optionId },
    }
  return { decision: 'reject', outcome: { outcome: 'cancelled' } }
}

/** Lexical prefix test. Realpath enforcement is `confineFsPath`'s. */
export function pathIsWithinRoot(path: string, root: string): boolean {
  const fromRoot = relative(root, path)
  return (
    fromRoot === '' ||
    (!isAbsolute(fromRoot) && fromRoot !== '..' && !fromRoot.startsWith(`..${sep}`))
  )
}

/** Resolve a possibly missing path through the realpath of its nearest existing ancestor. */
export function resolveFsPath(path: string, relativeRoot?: string): string {
  let ancestor = isAbsolute(path) ? path : join(relativeRoot ?? process.cwd(), path)
  const remainder: string[] = []
  while (true) {
    try {
      return join(realpathSync(ancestor), ...remainder.reverse())
    } catch {
      try {
        lstatSync(ancestor)
        throw new Error(`cannot resolve filesystem path ${path}`)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw new Error(`cannot resolve filesystem path ${path}`)
        }
      }
      const parent = dirname(ancestor)
      if (parent === ancestor) throw new Error(`cannot resolve filesystem path ${path}`)
      remainder.push(basename(ancestor))
      ancestor = parent
    }
  }
}

/**
 * The orchestrator process, not the sandboxed child, serves fs/read_text_file.
 * Reads are confined to the run worktree by realpath prefix.
 */
export function confineFsPath(path: string, root: string, method = 'readTextFile'): string {
  const rootName = method === 'readTextFile' ? 'run worktree' : 'allowed root'
  let realRoot: string
  try {
    realRoot = realpathSync(root)
  } catch {
    throw new Error(
      `ACP fs.${method} refused: ${method === 'readTextFile' ? 'worktree' : 'root'} ${root} is not readable`,
    )
  }
  let candidate: string
  try {
    candidate = resolveFsPath(path, realRoot)
  } catch {
    throw new Error(`ACP fs.${method} refused: ${path} is outside the ${rootName}`)
  }
  if (!pathIsWithinRoot(candidate, realRoot)) {
    throw new Error(`ACP fs.${method} refused: ${path} is outside the ${rootName}`)
  }
  return candidate
}

/** Validate a reply against the same Codex-normalized schema the CLI path hands the vendor. */
export function valueMatchesStrictSchema(
  schema: unknown,
  value: unknown,
  loadValidator: () => AjvValidator = loadAjvValidator,
): SchemaValidationResult {
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) {
    return { ok: false, failures: [schemaCompileFailure('schema must be an object')] }
  }
  const validator = loadValidator()
  try {
    const validate = validator.compile(schema)
    return validate(value)
      ? { ok: true }
      : { ok: false, failures: contractValidationFailures(validate.errors) }
  } catch (error) {
    return {
      ok: false,
      failures: [schemaCompileFailure(error)],
    }
  }
}
