import { type ChildProcess, spawn } from 'node:child_process'
import {
  appendFileSync,
  closeSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { Readable, Writable } from 'node:stream'
import * as acp from '@agentclientprotocol/sdk'
import { MCP_SERVER_NAME, PLATFORM_SLUG, WORKER_MCP_SERVER_NAME } from '../../../shared/brand.ts'
import { gooseProviderFile } from '../agent/goose-provider.ts'
import { terminateProcessGroup } from '../idle-kill.ts'
import { acpHarnessAttachesProjectServers } from '../mcp/mcp-native-attachment.ts'
import { createNoFollowFile } from '../no-follow-file.ts'
import { lowerRunChildPriority } from '../run/run-child-priority.ts'
import { runHarnessStateDir } from '../run-owned-paths.ts'
import type { SandboxRuntimeConfig } from '../sandbox/sandbox.ts'
import { sandboxLaunchArgv } from '../sandbox/sandbox.ts'
import { renderToolInput } from '../tool-event-text.ts'
import { acpWriteAdmission, writeAcpFile } from './acp-fs-write.ts'
import { establishAcpSession } from './acp-session.ts'
import {
  type AcpTrace,
  createAcpTrace,
  installAcpChildTrace,
  installAcpConnectionTrace,
  installAcpStreamTrace,
  traceAcpHandshake,
} from './acp-trace.ts'
import { sandboxReadinessRefusal } from './sandbox-readiness.ts'
import {
  ACP_PILOT_TASK,
  type AgentTransport,
  confineFsPath,
  decideAcpPermission,
  type NormalizedEvent,
  outcomeFromTransport,
  registerTransport,
  resolveAcpLaunchBin,
  resolveFsPath,
  stopErrorMessage,
  type TransportHandle,
  TransportOperationTimeout,
  type TransportResult,
  type TransportStartOpts,
  withTransportDeadline,
} from './transport.ts'
import { acpProjectMcpServers, acpStdioWorkerChannel } from './transport-acp-mcp.ts'
import type {
  AcpMessageUsage,
  AcpMessageUsageUpdate,
  AcpPromptUsage,
} from './transport-acp-types.ts'
import { acpRunUsage } from './transport-acp-usage.ts'
import type { AgentBilling } from './vendor-usage.ts'

type AcpUpdate = {
  sessionUpdate: string
  toolCallId?: string
  content?: { type?: string; text?: string } | unknown[]
  title?: string
  status?: string
  kind?: string
  used?: number
  cost?: { amount?: number; currency?: string } | null
  accumulatedInputTokens?: number
  accumulatedOutputTokens?: number
  messageId?: string | null
  usage?: AcpMessageUsage
  locations?: Array<{ path?: string }>
  rawInput?: unknown
  rawOutput?: unknown
}
type AcpTurnInput = {
  sessionId?: string | null
  updates: unknown[]
  stopReason?: string | null
  elicitation?: { message: string } | null
  error?: string | null
  timedOut?: boolean
  permissionEvents?: Extract<NormalizedEvent, { kind: 'permission' }>[]
  usage?: AcpPromptUsage
}
type Billing = AgentBilling

async function resolveWorkerRunId(value: string | undefined): Promise<string | null> {
  if (!value) return null
  const [{ resolveRunIdentifier }, { db }] = await Promise.all([
    import('../run/run-identifier.ts'),
    import('../database/db.ts'),
  ])
  return resolveRunIdentifier(db(), value)
}

/**
 * Resolve one permission request's edit locations through the same admission the
 * write handler uses: each location must land in a root `acpWriteAdmission`
 * admits (a writing run's worktree or scratch; a read-only run's scratch alone).
 * The admitted roots are realpath-resolved so the caller compares like values.
 */
export function resolveAcpEditLocations(
  input: {
    writing: boolean
    worktree: string
    scratch: string | undefined
    denyWrite?: string[]
  },
  locations: Array<{ path: string }> | null | undefined,
): { admittedRoots: string[]; locations: string[] } | null {
  if (!locations?.length || locations.some((location) => !isAbsolute(location.path))) return null
  const admittedRoots = new Set<string>()
  for (const location of locations) {
    const admission = acpWriteAdmission({
      writing: input.writing,
      worktree: input.worktree,
      scratch: input.scratch,
      path: location.path,
      denyWrite: input.denyWrite,
    })
    if (!admission.admitted) return null
    admittedRoots.add(admission.root)
  }
  try {
    return {
      admittedRoots: [...admittedRoots].map((root) => realpathSync(root)),
      locations: locations.map((location) => resolveFsPath(location.path)),
    }
  } catch {
    return null
  }
}
type GrokSessionResponse = {
  models?: { currentModelId?: unknown; availableModels?: unknown }
  _meta?: Record<string, unknown> | null
}

const ACP_HANDSHAKE_TIMEOUT_MS = 60_000
type AcpHandshakeStage = 'initialize' | 'session/load' | 'session/new'

class AcpHandshakeTimeout extends Error {}

/** Bound a startup request before callers have a transport handle or wall timer. */
export async function awaitAcpHandshake<T>(opts: {
  request: Promise<T>
  stage: AcpHandshakeStage
  harness: string
  pid: number | null
  terminate: () => Promise<unknown>
  schedule?: (callback: () => void, delay: number) => ReturnType<typeof setTimeout>
  unschedule?: (timer: ReturnType<typeof setTimeout>) => void
}): Promise<T> {
  try {
    return await withTransportDeadline({
      operation: opts.request,
      operationName: `ACP handshake ${opts.stage}`,
      timeoutMs: ACP_HANDSHAKE_TIMEOUT_MS,
      onTimeout: opts.terminate,
      schedule: opts.schedule,
      unschedule: opts.unschedule,
    })
  } catch (error) {
    if (!(error instanceof TransportOperationTimeout)) throw error
    throw new AcpHandshakeTimeout(
      `ACP handshake refusal: ${opts.stage} timed out after ${ACP_HANDSHAKE_TIMEOUT_MS}ms ` +
        `for ${opts.harness} harness (pid ${opts.pid ?? 'unknown'}); inspect the harness ` +
        `startup logs, fix the stalled stage, and rerun the command`,
    )
  }
}

/** Persist the text observed so far without waiting for a terminal prompt response. */
export function persistAcpUpdates(
  outPath: string,
  sessionId: string | null,
  updates: unknown[],
): void {
  writeFileSync(outPath, normalizeAcpTurn({ sessionId, updates }).output)
}

/** Grok 1.0.13 accepts its ACP model as an extension on session/new. */
export function grokSessionMeta(model: string | undefined): Record<string, unknown> | undefined {
  return model ? { modelId: model } : undefined
}

/** Read back the model Grok says the session actually uses. */
export function grokEffectiveModel(
  response: GrokSessionResponse,
  requested: string | undefined,
  explicit: boolean,
): string | null {
  const current = response.models?.currentModelId
  const effective = typeof current === 'string' && current.trim() ? current : null
  if (explicit && (!effective || effective !== requested)) {
    throw new Error(
      `${ACP_PILOT_TASK} Grok ACP model refusal: requested ${JSON.stringify(requested)}; ` +
        `session reported ${effective ? JSON.stringify(effective) : 'no effective model'}`,
    )
  }
  return effective
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function asUpdate(value: unknown): AcpUpdate | null {
  if (!isRecord(value) || typeof value.sessionUpdate !== 'string') return null
  return value as AcpUpdate
}

function isMessageUsageUpdate(update: AcpUpdate): update is AcpMessageUsageUpdate {
  return update.sessionUpdate === 'message_usage'
}

function acpUsageEvent(
  tokens: number,
  costUsd: number | null,
  usageUpdates: readonly AcpMessageUsageUpdate[],
  promptUsage: AcpTurnInput['usage'],
): Extract<NormalizedEvent, { kind: 'usage' }> {
  const per = usageUpdates.length === 1 && promptUsage == null ? 'call' : 'turn'
  return { kind: 'usage', tokens, costUsd, per }
}

function textOf(content: AcpUpdate['content']): string {
  if (
    content &&
    !Array.isArray(content) &&
    content.type === 'text' &&
    typeof content.text === 'string'
  ) {
    return content.text
  }
  return ''
}

function toolCallTarget(update: AcpUpdate): string | undefined {
  if (Array.isArray(update.locations)) {
    for (const location of update.locations) {
      if (typeof location?.path === 'string' && location.path) return location.path
    }
  }
  if (
    isRecord(update.rawInput) &&
    typeof update.rawInput.path === 'string' &&
    update.rawInput.path
  ) {
    return update.rawInput.path
  }
  return undefined
}

function toolCallResult(update: AcpUpdate): string | undefined {
  if (typeof update.rawOutput === 'string' && update.rawOutput) return update.rawOutput
  if (!Array.isArray(update.content)) return undefined
  const parts: string[] = []
  for (const item of update.content) {
    if (!isRecord(item)) continue
    if (
      item.type === 'content' &&
      isRecord(item.content) &&
      item.content.type === 'text' &&
      typeof item.content.text === 'string'
    ) {
      parts.push(item.content.text)
    } else if (item.type === 'text' && typeof item.text === 'string') {
      parts.push(item.text)
    }
  }
  return parts.length ? parts.join('') : undefined
}

function toolUpdateFields(update: AcpUpdate) {
  const locations = Array.isArray(update.locations)
    ? update.locations.flatMap((location) =>
        typeof location?.path === 'string' && location.path ? [{ path: location.path }] : [],
      )
    : undefined
  return {
    target: toolCallTarget(update),
    input: renderToolInput(update.rawInput),
    result: toolCallResult(update),
    locations,
  }
}

function toolEvent(update: AcpUpdate): Extract<NormalizedEvent, { kind: 'tool' }> {
  const fields = toolUpdateFields(update)
  return {
    kind: 'tool',
    phase: update.sessionUpdate === 'tool_call_update' ? 'update' : 'start',
    toolCallId: update.toolCallId,
    title: update.title ?? update.sessionUpdate,
    status: update.status,
    toolKind: update.kind,
    target: fields.target,
    input: fields.input,
    result: fields.result,
    ...(fields.locations?.length ? { locations: fields.locations } : {}),
  }
}

function mergeToolUpdate(
  known: Extract<NormalizedEvent, { kind: 'tool' }>,
  update: AcpUpdate,
): void {
  if (update.status) known.status = update.status
  if (update.title) known.title = update.title
  if (update.kind) known.toolKind = update.kind
  const fields = toolUpdateFields(update)
  if (fields.target) known.target = fields.target
  if (fields.input !== undefined) known.input = fields.input
  if (fields.result) known.result = fields.result
  if (fields.locations?.length) {
    known.locations = [...(known.locations ?? []), ...fields.locations]
  }
}

/**
 * Fold ACP session updates into orchestrator's existing run facts: text, tokens,
 * session id, stop reason, and a terminal outcome. The store never sees ACP.
 *
 * A non-end_turn stop is a failure even when some agent text already arrived,
 * except elicitation which is asking.
 */
export function normalizeAcpTurn(
  input: AcpTurnInput,
  billing: Billing = 'unknown',
): TransportResult {
  const events: NormalizedEvent[] = []
  const chunks: string[] = []
  const usageUpdates: AcpMessageUsageUpdate[] = []
  const sessionId = input.sessionId ?? null
  if (sessionId) events.push({ kind: 'session', sessionId })
  for (const event of input.permissionEvents ?? []) events.push(event)

  // ACP splits one tool call across a `tool_call` (kind, title, locations,
  // input) and later `tool_call_update`s (status, output). Goose sends the
  // updates with nothing but the status, so an event built per update never
  // carries both "completed" and the target, and the registration probe's
  // readsRepo gate could not be satisfied by a harness that had read the file
  // (2026-09-07, qwen36-goose: three events, statuses unknown, unknown, completed,
  // the sentinel in the final reply). Updates fold into the call they name.
  const toolCalls = new Map<string, Extract<NormalizedEvent, { kind: 'tool' }>>()
  for (const raw of input.updates) {
    const update = asUpdate(isRecord(raw) && 'update' in raw ? raw.update : raw)
    if (!update) continue
    if (isMessageUsageUpdate(update)) usageUpdates.push(update)
    switch (update.sessionUpdate) {
      case 'agent_message_chunk': {
        const text = textOf(update.content)
        if (text) {
          chunks.push(text)
          events.push({ kind: 'text', text })
        }
        break
      }
      case 'tool_call':
      case 'tool_call_update': {
        const known = update.toolCallId ? toolCalls.get(update.toolCallId) : undefined
        if (update.sessionUpdate === 'tool_call_update' && known) {
          mergeToolUpdate(known, update)
          break
        }
        const event = toolEvent(update)
        events.push(event)
        if (update.toolCallId) toolCalls.set(update.toolCallId, event)
        break
      }
      case 'usage_update':
        // ACP `used` is context-window occupancy. Goose's custom notification
        // also carries session-cumulative counters, but per-message updates are
        // the run-local source and avoid double-counting resumed sessions.
        break
      case 'message_usage':
        break
      default:
        break
    }
  }

  const { tokens, costUsd, vendorUsage } = acpRunUsage(usageUpdates, input.usage ?? null, billing)
  if (tokens !== null) events.push(acpUsageEvent(tokens, costUsd, usageUpdates, input.usage))

  if (input.elicitation) {
    events.push({ kind: 'elicitation', message: input.elicitation.message })
  }

  let stopReason = input.stopReason ?? null
  if (input.timedOut) stopReason = 'timeout'
  if (input.error) events.push({ kind: 'error', error: input.error })
  if (stopReason) events.push({ kind: 'stop', reason: stopReason })

  const output = chunks.join('')
  const asking = Boolean(input.elicitation)
  let error: string | null = input.error ?? null
  if (!error && !asking && stopReason && stopReason !== 'end_turn') {
    error = stopErrorMessage(stopReason)
  }
  if (!error && !asking && !output.trim() && !stopReason) {
    error = 'ACP turn produced no agent message'
  }

  const raw = input.updates.map((update) => JSON.stringify(update)).join('\n')
  const folded = outcomeFromTransport({
    asking,
    error,
    exitCode: 0,
    output,
    stopReason,
  })
  let exitCode = 0
  if (folded.status === 'failed') {
    exitCode = stopReason === 'timeout' || stopReason === 'cancelled' ? 143 : 1
  }

  return {
    output,
    stdout: raw,
    stderr: '',
    raw,
    parsed: { text: output, tokens, costUsd, stopReason, error: error ?? undefined },
    tokens,
    costUsd,
    vendorUsage,
    sessionId,
    stopReason,
    error,
    exitCode,
    pid: null,
    events,
    asking,
    failureKind: folded.failureKind,
    status: folded.status,
    questions:
      asking && input.elicitation
        ? [
            {
              question: input.elicitation.message,
              why: 'ACP elicitation/create mapped to the orchestrator ask channel',
            },
          ]
        : [],
  }
}

function normalizeAcpAgentTurn(
  agent: TransportStartOpts['agent'],
  input: AcpTurnInput,
): TransportResult {
  return normalizeAcpTurn(input, agent.billing)
}

function warnAcpLoadRejection(opts: TransportStartOpts, reason: string): void {
  opts.onWarning?.(
    `ACP session/load explicitly rejected ${opts.session}; continued in a fresh session: ${reason}`,
  )
}

function webStream(
  child: ChildProcess,
  trace: AcpTrace | null,
): ReturnType<typeof acp.ndJsonStream> {
  if (!child.stdin || !child.stdout) throw new Error('ACP agent stdio is not a pipe')
  if (trace) installAcpStreamTrace(trace, child.stdin, child.stdout)
  const input = Writable.toWeb(child.stdin)
  const output = Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>
  return acp.ndJsonStream(input, output)
}

export function acpHarnessArgv(harness: string, leaderSocket?: string | null): string[] {
  if (harness === 'grok') return ['agent', 'stdio', '--leader-socket', leaderSocket!]
  if (harness === 'opencode' || harness === 'goose') return ['acp']
  return []
}

export function acpClientCapabilities(harness: string): acp.ClientCapabilities {
  return {
    fs: { readTextFile: true, writeTextFile: true },
    elicitation: { form: {} },
    ...(harness === 'goose' ? { _meta: { goose: { customNotifications: true } } } : {}),
  }
}

function readTextFile(path: string, line?: number | null, limit?: number | null): string {
  const body = readFileSync(path, 'utf8')
  if (line == null && limit == null) return body
  const lines = body.split('\n')
  const start = Math.max((line ?? 1) - 1, 0)
  const end = limit == null ? lines.length : start + limit
  return lines.slice(start, end).join('\n')
}

/** Add only the per-run Grok leader socket to the profile persisted for srt. */
export function acpSandboxProfile(
  profile: SandboxRuntimeConfig,
  leaderSocket: string | null,
): SandboxRuntimeConfig {
  if (!leaderSocket) return profile
  return {
    ...profile,
    network: {
      ...profile.network,
      allowUnixSockets: [...profile.network.allowUnixSockets, leaderSocket],
    },
  }
}

/** Grok must create its leader inside the directory the run may write. */
export function acpLeaderSocketPath(outPath: string, runtimeDir?: string): string {
  return runtimeDir ? join(runtimeDir, 'grok-leader.sock') : `${outPath}.leader.sock`
}

function opencodeConfigContent(baseUrl: string, model: string, apiKey: string): string {
  return JSON.stringify({
    model: `orch-local/${model}`,
    provider: {
      'orch-local': {
        npm: '@ai-sdk/openai-compatible',
        name: 'orchestrator local backend',
        options: { baseURL: baseUrl, apiKey },
        models: { [model]: { name: model } },
      },
    },
  })
}

export function acpEnvironment(opts: TransportStartOpts): Record<string, string> {
  const env: Record<string, string> = {
    ...opts.env,
    ...opts.recipeEnvironment,
    NO_BROWSER: '1',
    INITIAL_AGENT_MODE: 'read-only',
  }
  if (opts.model) env.CODEX_CONFIG = JSON.stringify({ model: opts.model })
  if (opts.agent.harness === 'opencode' && opts.agent.baseUrl && opts.model) {
    env.OPENCODE_CONFIG_CONTENT = opencodeConfigContent(
      opts.agent.baseUrl,
      opts.model,
      opts.env.OPENAI_API_KEY!,
    )
  }
  if (opts.agent.harness === 'goose') {
    const stateDir = opts.srt ? runHarnessStateDir(opts.srt.runtimeDir) : dirname(opts.outPath)
    env.XDG_STATE_HOME = stateDir
    env.XDG_DATA_HOME = stateDir
    env.XDG_CONFIG_HOME = stateDir
  }
  return env
}

function ensureGooseProviderDirectory(path: string): void {
  const entry = lstatSync(path, { throwIfNoEntry: false })
  if (!entry) {
    mkdirSync(path, { mode: 0o700 })
    return
  }
  if (entry.isSymbolicLink() || !entry.isDirectory()) {
    throw new Error(
      `goose provider refusal: ${path} is not a real directory; remove the symlink or non-directory before launch`,
    )
  }
}

export function writeGooseProviderConfig(
  configHome: string,
  provider: { name: string; content: string },
): void {
  const gooseDirectory = join(configHome, 'goose')
  ensureGooseProviderDirectory(gooseDirectory)
  const directory = join(gooseDirectory, 'custom_providers')
  ensureGooseProviderDirectory(directory)
  const path = join(directory, `${provider.name}.json`)
  if (lstatSync(path, { throwIfNoEntry: false })) unlinkSync(path)
  const fd = createNoFollowFile(path)
  try {
    writeFileSync(fd, provider.content)
  } finally {
    closeSync(fd)
  }
}

function writeGooseProviderFile(
  opts: TransportStartOpts,
  environment: Record<string, string>,
): void {
  if (opts.agent.harness !== 'goose') return
  const contextLimit = environment.GOOSE_CONTEXT_LIMIT
    ? Number(environment.GOOSE_CONTEXT_LIMIT)
    : null
  const provider = gooseProviderFile({
    name: opts.agent.name,
    baseUrl: opts.agent.baseUrl,
    model: opts.agent.model ?? '',
    contextLimit,
    requestSettings: opts.agent.requestSettings,
  })
  if (!provider) return
  writeGooseProviderConfig(environment.XDG_CONFIG_HOME!, provider)
}

async function acpLaunchArgv(
  opts: TransportStartOpts,
  profile: SandboxRuntimeConfig | null,
  bin: string,
  agentArgv: string[],
): Promise<string[]> {
  if (!profile || !opts.srt) return [bin, ...agentArgv]
  try {
    return await sandboxLaunchArgv(profile, bin, agentArgv, opts.srt.temporaryDirectory)
  } catch (error) {
    const launchError = error instanceof Error ? error.message : String(error)
    const refusal = await sandboxReadinessRefusal({
      srt: Boolean(opts.srt),
      turnFailed: true,
      stderr: '',
      launchError,
    })
    if (refusal) throw new Error(refusal, { cause: error })
    throw error
  }
}

function openAcpTrace(
  opts: TransportStartOpts,
  child: ReturnType<typeof spawnAcpChild>,
  bin: string,
  agentArgv: string[],
  profile: SandboxRuntimeConfig | null,
): AcpTrace | null {
  return createAcpTrace(
    opts.env.BOTTEGA_ACP_TRACE,
    opts.env.BOTTEGA_RUN_ID ?? 'unknown-run',
    child.pid ?? 0,
    bin,
    agentArgv,
    opts.cwd,
    profile !== null,
    [opts.env.BOTTEGA_RUN_TOKEN ?? ''],
  )
}

function acpUsage(response: { _meta?: unknown; usage?: unknown }): AcpTurnInput['usage'] {
  const meta = isRecord(response._meta) ? response._meta : null
  const nested = meta && isRecord(meta.usage) ? meta.usage : null
  const direct = isRecord(response.usage) ? response.usage : null
  const usage = (nested ?? direct) as Record<string, unknown> | null
  const inputTokens = usage && typeof usage.inputTokens === 'number' ? usage.inputTokens : undefined
  const outputTokens =
    usage && typeof usage.outputTokens === 'number' ? usage.outputTokens : undefined
  const totalTokens = usage && typeof usage.totalTokens === 'number' ? usage.totalTokens : undefined
  const costTicks = usage && typeof usage.costUsdTicks === 'number' ? usage.costUsdTicks : undefined
  const costUsd = costTicks === undefined ? undefined : costTicks / 1_000_000_000
  return inputTokens !== undefined ||
    outputTokens !== undefined ||
    totalTokens !== undefined ||
    costUsd !== undefined
    ? { inputTokens, outputTokens, totalTokens, costUsd }
    : null
}

/** The worker channel first, followed by the run's selected project servers. */
export function acpMcpServers(opts: TransportStartOpts): acp.McpServer[] {
  if (!acpHarnessAttachesProjectServers(opts.agent.harness ?? opts.agent.name)) return []
  return [...acpWorkerChannel(opts), ...acpProjectMcpServers(opts.projectMcpSelection)]
}

function acpWorkerChannel(opts: TransportStartOpts): acp.McpServer[] {
  // Identity gates only the worker channel; registration probes still attach project servers.
  if (!opts.env.BOTTEGA_RUN_ID || !opts.env.BOTTEGA_RUN_TOKEN) return []
  if (!(opts.writingAcp && opts.ask?.kind === 'endpoint')) return acpStdioWorkerChannel(opts.env)
  return [
    {
      type: 'http',
      name: WORKER_MCP_SERVER_NAME,
      url: opts.ask.url,
      headers: [{ name: 'Authorization', value: `Bearer ${opts.env.BOTTEGA_RUN_TOKEN}` }],
    },
  ]
}

export function observeAcpUpdate(
  params: unknown,
  updates: unknown[],
  outPath: string,
  sessionId: string | null,
  pushEvent: (event: NormalizedEvent) => void,
  billing: AgentBilling,
  live = true,
): void {
  updates.push(params)
  const folded = normalizeAcpTurn({ sessionId, updates: [params] }, billing)
  if (folded.output) appendFileSync(outPath, folded.output)
  for (const event of folded.events) {
    const liveEvent = liveAcpEvent(live, event)
    if (liveEvent) pushEvent(liveEvent)
  }
}

/** session/load replays the transcript as notifications; only those after `prompted` flips, immediately before session/prompt, are live. */
export function liveAcpEvent(prompted: boolean, event: NormalizedEvent): NormalizedEvent | null {
  return prompted && event.kind !== 'session' && event.kind !== 'stop' ? event : null
}

function beginAcpTurn(updates: unknown[], outPath: string): void {
  updates.length = 0
  writeFileSync(outPath, '')
}

export function configuredAcpAsk(
  opts: TransportStartOpts,
): { kind: 'command'; argv: string[] } | { kind: 'endpoint'; url: string } | null {
  if (opts.agent.name === 'grok') {
    const argv = opts.agent.askServerCommand?.(opts.env) ?? null
    return argv ? { kind: 'command', argv } : null
  }
  if (opts.writingAcp && opts.ask?.kind === 'endpoint') return opts.ask
  const server = acpMcpServers(opts).find((entry) => entry.name === WORKER_MCP_SERVER_NAME)
  if (!server) return null
  if ('command' in server)
    return { kind: 'command', argv: [server.command, ...(server.args ?? [])] }
  return server.type === 'http' || server.type === 'sse'
    ? { kind: 'endpoint', url: server.url }
    : null
}

function spawnAcpChild(launch: string[], opts: TransportStartOpts) {
  const environment = acpEnvironment(opts)
  writeGooseProviderFile(opts, environment)
  return lowerRunChildPriority(
    spawn(launch[0]!, launch.slice(1), {
      cwd: opts.cwd,
      env: environment,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    }),
    opts.onWarning,
  )
}

/**
 * The permission decision for one ACP tool-call request, resolved through the
 * same admission the write handler uses: a writing run's worktree or scratch, a
 * read-only run's scratch alone. Extracted so the permission edge stays small
 * and reads one decision with the write path.
 */
function acpPermissionDecision(
  opts: Pick<TransportStartOpts, 'writingAcp' | 'cwd' | 'env'>,
  toolCall: { kind?: string | null; locations?: Array<{ path: string }> | null },
  options: Array<{ optionId: string; kind: string }>,
): ReturnType<typeof decideAcpPermission> {
  const editLocations = resolveAcpEditLocations(
    {
      writing: opts.writingAcp === true,
      worktree: opts.cwd,
      scratch: opts.env.BOTTEGA_SCRATCH,
    },
    toolCall.locations,
  )
  return decideAcpPermission(
    toolCall.kind ?? undefined,
    options,
    editLocations?.locations,
    editLocations?.admittedRoots,
  )
}

async function acpOpenFailure(
  error: unknown,
  stderr: string,
  opts: TransportStartOpts,
): Promise<Error> {
  if (error instanceof Error && error.message.startsWith('sandbox runtime readiness failed')) {
    return error
  }
  const originalError = String((error as Error)?.message ?? error)
  const joined = [originalError, stderr].filter(Boolean).join('\n')
  const refusal = await sandboxReadinessRefusal({
    srt: Boolean(opts.srt),
    turnFailed: true,
    stderr,
    launchError: originalError,
    originalError: joined,
  })
  return new Error(refusal ?? joined, { cause: refusal ? error : undefined })
}

async function openAcp(opts: TransportStartOpts): Promise<TransportHandle> {
  const grok = opts.agent.name === 'grok'
  const bin = opts.bin ?? resolveAcpLaunchBin(opts.agent)
  const leaderSocket = grok ? acpLeaderSocketPath(opts.outPath, opts.srt?.runtimeDir) : null
  const agentArgv = acpHarnessArgv(opts.agent.harness ?? opts.agent.name, leaderSocket)
  const profile = opts.srt ? acpSandboxProfile(opts.srt.profile, leaderSocket) : null
  const launch = await acpLaunchArgv(opts, profile, bin, agentArgv)
  const child = spawnAcpChild(launch, opts)
  const trace = openAcpTrace(opts, child, bin, agentArgv, profile)
  installAcpChildTrace(trace, child)
  const stderrChunks: Buffer[] = []
  child.stderr?.on('data', (chunk: Buffer) => stderrChunks.push(chunk))
  const updates: unknown[] = []
  const liveEvents: NormalizedEvent[] = []
  const permissionEvents: Extract<NormalizedEvent, { kind: 'permission' }>[] = []
  const eventWaiters: Array<(event: NormalizedEvent | null) => void> = []
  let elicitation: { message: string } | null = null
  let elicitationFallback: string | null = null
  let closed = false
  let prompted = false
  let sessionId: string | null = opts.session ?? null
  let effectiveModel: string | null = null
  let loadSessionAdvertised = false
  let connection: acp.ClientConnection | null = null
  let ctx: acp.ClientContext | null = null

  const pushEvent = (event: NormalizedEvent) => {
    liveEvents.push(event)
    const wait = eventWaiters.shift()
    if (wait) wait(event)
  }
  const billing = opts.agent.billing
  const observeUpdate = (req: { params: unknown }) =>
    observeAcpUpdate(req.params, updates, opts.outPath, sessionId, pushEvent, billing, prompted)

  const app = acp
    .client({ name: MCP_SERVER_NAME })
    .onRequest(acp.methods.client.session.requestPermission, (req) => {
      // orchestrator replies allow/reject here; the sandboxed child does not. Read-class
      // tools and edits admitted by the write handler's roots (a writing run's
      // worktree or scratch; a read-only run's scratch alone) may run. Gap: the
      // architect never sees the prompt — the decision is the pilot policy, not a ruling.
      const title = req.params.toolCall.title ?? 'tool'
      const toolKind = req.params.toolCall.kind ?? undefined
      const optionKinds = req.params.options.map((option) => option.kind)
      const decided = acpPermissionDecision(opts, req.params.toolCall, req.params.options)
      const event: Extract<NormalizedEvent, { kind: 'permission' }> = {
        kind: 'permission',
        title,
        optionKinds,
        toolKind,
        decision: decided.decision,
      }
      permissionEvents.push(event)
      pushEvent(event)
      return { outcome: decided.outcome }
    })
    .onRequest(acp.methods.client.elicitation.create, async (req) => {
      elicitation = { message: req.params.message }
      pushEvent({ kind: 'elicitation', message: req.params.message })
      if (req.params.mode === 'form') {
        const requested = isRecord(req.params.requestedSchema) ? req.params.requestedSchema : {}
        const properties = isRecord(requested.properties) ? requested.properties : {}
        const fields = Object.entries(properties)
        const stringFields = fields.filter(([, schema]) => {
          if (!isRecord(schema)) return false
          return (
            schema.type === 'string' ||
            (Array.isArray(schema.type) && schema.type.includes('string'))
          )
        })
        if (fields.length === 1 && stringFields.length === 1) {
          const runId = await resolveWorkerRunId(opts.env.BOTTEGA_RUN_ID)
          if (runId) {
            const { ask } = await import('../ask/ask.ts')
            const { db } = await import('../database/db.ts')
            const answer = await ask({
              runId,
              question: req.params.message,
              why: `ACP form elicitation delivered through ${PLATFORM_SLUG} question answer`,
            })
            if (answer.answered) {
              db()
                .query("UPDATE run SET status='running' WHERE record_id=? AND status='asking'")
                .run(runId)
              elicitation = null
              return {
                action: 'accept' as const,
                content: { [stringFields[0]![0]]: answer.answer },
              }
            }
            elicitationFallback = answer.reason
          } else {
            elicitationFallback = 'ACP elicitation had no authenticated orchestrator run identity'
          }
        } else {
          elicitationFallback = 'ACP elicitation schema was not exactly one string-compatible field'
        }
      } else {
        elicitationFallback = `ACP elicitation mode ${req.params.mode} is not a one-field form`
      }
      return { action: 'cancel' as const }
    })
    .onRequest(acp.methods.client.fs.readTextFile, (req) => {
      // The orchestrator process, not the sandboxed child, serves this read. Confine
      // to the run worktree by realpath prefix; anything outside is refused.
      const confined = confineFsPath(req.params.path, opts.cwd)
      const content = readTextFile(confined, req.params.line, req.params.limit)
      return { content }
    })
    .onRequest(acp.methods.client.fs.writeTextFile, (req) => {
      // ACP has no result object. A writing run writes in its run worktree as
      // well as its scratch directory; a read-only run writes only the reply
      // carrier into scratch. Both roots are confined by realpath prefix.
      writeAcpFile({
        writingAcp: opts.writingAcp === true,
        worktree: opts.cwd,
        scratch: opts.env.BOTTEGA_SCRATCH,
        path: req.params.path,
        content: req.params.content,
      })
      return {}
    })
    .onNotification(acp.methods.client.session.update, observeUpdate)
    .onNotification('_goose/unstable/session/update', (params) => params, observeUpdate)

  const stream = webStream(child, trace)
  connection = app.connect(stream)
  installAcpConnectionTrace(trace, connection.closed)
  ctx = connection.agent

  try {
    const handshake = <T>(request: Promise<T>, stage: AcpHandshakeStage) =>
      traceAcpHandshake(trace, stage, () =>
        awaitAcpHandshake({
          request,
          stage,
          harness: opts.agent.harness ?? opts.agent.name,
          pid: child.pid ?? null,
          terminate: () => terminateProcessGroup(child.pid ?? 0, { direct: child }),
        }),
      )
    const initialized = await handshake(
      ctx.request(acp.methods.agent.initialize, {
        // ACP has no result object, so the reply file is the one advertised write.
        // Gap: usage_update.used is session context, not CLI input+output.
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: acpClientCapabilities(opts.agent.harness ?? opts.agent.name),
        clientInfo: { name: MCP_SERVER_NAME, version: '0.1.0' },
      }),
      'initialize',
    )
    loadSessionAdvertised = initialized.agentCapabilities?.loadSession === true
    // The ruling channel is transport infrastructure, not a project MCP opt-in.
    // codex-acp needs it on session/new. Grok loads the per-run config prepared
    // in GROK_HOME; passing the same stdio server here makes 1.0.13 reject
    // session/new with "Path not found."
    const mcpServers = acpMcpServers(opts)
    const established = await establishAcpSession({
      connection: {
        loadSession: (request) =>
          handshake(ctx!.request(acp.methods.agent.session.load, request), 'session/load'),
        newSession: (request) =>
          handshake(
            ctx!.request(acp.methods.agent.session.new, {
              ...request,
              ...(grok ? { _meta: grokSessionMeta(opts.model) } : {}),
            }),
            'session/new',
          ),
      },
      cwd: opts.cwd,
      mcpServers,
      sessionId: opts.session,
      fallbackToNew: Boolean(opts.session),
      loadFailureKilledProcess: (error) => error instanceof AcpHandshakeTimeout,
      onLoadFailure: (reason) => warnAcpLoadRejection(opts, reason),
    })
    sessionId = established.sessionId
    if (grok) {
      effectiveModel = grokEffectiveModel(
        established.response as GrokSessionResponse,
        opts.model,
        Boolean(opts.modelExplicit),
      )
    }
    if (sessionId) pushEvent({ kind: 'session', sessionId })
  } catch (error) {
    closed = true
    persistAcpUpdates(opts.outPath, sessionId, updates)
    try {
      await terminateProcessGroup(child.pid ?? 0, { direct: child })
    } catch {
      /* already gone */
    }
    if (leaderSocket) rmSync(leaderSocket, { force: true })
    const stderr = Buffer.concat(stderrChunks).toString('utf8').trim()
    throw await acpOpenFailure(error, stderr, opts)
  }

  let collectPromise: Promise<TransportResult> | null = null
  let cancelled = false
  let terminalUsage: AcpTurnInput['usage'] = null

  const finishEvents = () => {
    for (const wait of eventWaiters) wait(null)
    eventWaiters.length = 0
  }

  const handle: TransportHandle = {
    pid: child.pid ?? null,
    effectiveModel,
    loadSessionAdvertised,
    kill(_sig) {
      void terminateProcessGroup(child.pid ?? 0, { direct: child })
    },
    async prompt(text) {
      if (!ctx || !sessionId) throw new Error('ACP session is not open')
      if (prompted) return
      prompted = true
      const blocks: acp.ContentBlock[] = [{ type: 'text', text }]
      if (opts.schemaPath) {
        try {
          const schema = readFileSync(opts.schemaPath, 'utf8')
          blocks.push({
            type: 'text',
            text: `\nRespond with JSON matching this schema and nothing else:\n${schema}`,
          })
        } catch {
          /* schema is best-effort on the wire; run.ts validates */
        }
      }
      beginAcpTurn(updates, opts.outPath)
      const promptWork = ctx.request(acp.methods.agent.session.prompt, {
        // orchestrator sends the bound prompt as text blocks; schema is also inlined.
        sessionId,
        prompt: blocks,
      })
      collectPromise = (async () => {
        let stopReason: string | null = null
        let error: string | null = null
        try {
          const response = await promptWork
          stopReason = response.stopReason
          terminalUsage = acpUsage(response)
        } catch (cause) {
          error = String((cause as Error)?.message ?? cause)
        }
        let result: ReturnType<typeof normalizeAcpTurn>
        try {
          const stderr = Buffer.concat(stderrChunks).toString('utf8')
          result = normalizeAcpAgentTurn(opts.agent, {
            sessionId,
            updates,
            stopReason,
            elicitation,
            error,
            usage: terminalUsage,
            timedOut: cancelled,
            permissionEvents,
          })
          result.stderr = elicitationFallback
            ? [stderr, elicitationFallback].filter(Boolean).join('\n')
            : stderr
          result.pid = child.pid ?? null
          result.effectiveModel = effectiveModel
          writeFileSync(opts.outPath, result.output)
          if (result.stopReason) pushEvent({ kind: 'stop', reason: result.stopReason })
        } finally {
          // Waiters on events() must wake on every exit path (review 349).
          closed = true
          finishEvents()
        }
        try {
          connection?.close()
        } catch {
          /* already closed */
        }
        // Both paid adapters are long-lived stdio servers. A completed prompt is
        // the end of this orchestrator run, so do not leave the adapter (or Grok's
        // per-run leader) alive after its result has been collected.
        void terminateProcessGroup(child.pid ?? 0, { direct: child })
        if (leaderSocket) rmSync(leaderSocket, { force: true })
        return result
      })()
    },
    async *events() {
      for (const event of liveEvents) yield event
      while (!closed) {
        const next = await new Promise<NormalizedEvent | null>((resolve) => {
          eventWaiters.push(resolve)
        })
        if (!next) break
        yield next
      }
    },
    async cancel() {
      // orchestrator tells the agent to stop; harness cancel is a timeout, matching run.ts.
      cancelled = true
      if (ctx && sessionId) {
        try {
          await ctx.notify(acp.methods.agent.session.cancel, { sessionId })
        } catch {
          /* agent may already be gone */
        }
      }
      void terminateProcessGroup(child.pid ?? 0, { direct: child })
      if (leaderSocket) rmSync(leaderSocket, { force: true })
    },
    async collect() {
      if (!prompted) await handle.prompt(opts.prompt)
      if (!collectPromise) throw new Error('ACP collect called before prompt')
      return collectPromise
    },
  }
  return handle
}

const acpTransport: AgentTransport = {
  name: 'acp',
  canInjectMidTurn: false,
  configuredAsk: configuredAcpAsk,
  start(opts) {
    return openAcp(opts)
  },
  prompt(handle, text) {
    return handle.prompt(text)
  },
  events(handle) {
    return handle.events()
  },
  cancel(handle) {
    return handle.cancel()
  },
  resume(opts) {
    return openAcp({ ...opts, resume: true })
  },
}
export function registerAcpTransport(): void {
  registerTransport('acp', () => acpTransport)
}
registerAcpTransport()
