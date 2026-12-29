// concern: one registration probe transport turn
/** Runs and records one probe turn. Must not know capability policy or CLI grammar. */
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import type { ProjectConfigTarget as ProjectCredentialTarget } from '../config-store/runtime.ts'
import { writableDb } from '../database/db.ts'
import { recordRunWarning } from '../events.ts'
import { MINTED_SERVER } from '../mcp/mcp-probe.ts'
import { workerMcpLaunchSelection, writerProxyRoute } from '../run/run-mcp-launch-scope.ts'
import { nextRunNumber } from '../run/run-number.ts'
import { prepareRunTemp } from '../run/run-temp.ts'
import { quotaReadingsColumnValues } from '../run/run-usage-columns.ts'
import { writingRunTempDir } from '../run-owned-paths.ts'
import {
  type CodexMcpScope,
  codexProjectServersFromSelection,
  codexTransportMcpScope,
} from '../sandbox/codex-mcp-scope.ts'
import { prepareCodexHome } from '../sandbox/sandbox.ts'
import { workerDenyReadPaths } from '../sandbox/worker-deny-read-paths.ts'
import { harnessCollectsQuotaReadings } from '../transport/codex-quota.ts'
import { EMPTY_QUOTA_READINGS } from '../transport/quota-readings.ts'
import type {
  AgentTransport,
  NormalizedEvent,
  TransportHandle,
  TransportResult,
} from '../transport/transport.ts'
import { srtScope, withTransportDeadline } from '../transport/transport.ts'
import { gooseSessionContextProfile } from '../transport/transport-goose-context-profile.ts'
import type { WritingProbeConfinement } from './agent-writing-probe.ts'
import type { Agent } from './agents.ts'
import { claudeOAuthTokenEnvironment } from './claude-oauth-token.ts'
import { endpointApiKeyForProject } from './endpoint-api-key.ts'
import { workerHarnessName } from './worker-launch-env.ts'

type ProbeTurnInput = {
  name: string
  scratch: string
  agent: Agent
  transport: AgentTransport
  id: string
  prompt: string
  schema?: string
  mcp?: boolean
  writing?: WritingProbeConfinement
  session?: string
  environment?: Record<string, string>
  project?: ProjectCredentialTarget | null
  resolveEndpoint?: typeof endpointApiKeyForProject
}

type ProbeTurnResult = {
  status: TransportResult['status']
  output: string
  parsed: TransportResult['parsed']
  events: NormalizedEvent[]
  sessionId: string | null
  loadSessionAdvertised: boolean
  compactions: number | null
}

const probeCwd = (input: ProbeTurnInput): string =>
  input.writing?.cwd ?? join(input.scratch, 'repo')
const probeScratchDir = (input: ProbeTurnInput): string =>
  input.writing?.scratchDir ?? input.scratch

function insertProbeTurn(input: ProbeTurnInput, started: number): string {
  const row = writableDb()
    .query(
      `INSERT INTO run (record_id,number,started_at,agent,job,cwd,prompt_sha,prompt_bytes,prompt_head,probe,status,model,transport)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING record_id`,
    )
    .get(
      newRecordId(),
      nextRunNumber(writableDb()),
      new Date(started).toISOString(),
      input.name,
      `agent-probe-${input.id}`,
      probeCwd(input),
      createHash('sha256').update(input.prompt).digest('hex'),
      Buffer.byteLength(input.prompt),
      input.prompt.slice(0, 240),
      1,
      'running',
      input.agent.model ?? null,
      input.agent.defaultTransport,
    ) as { record_id: string }
  return row.record_id
}

async function resolvedProbeEnvironment(
  name: string,
  agent: Agent,
  scratch: string,
  project: ProjectCredentialTarget | null,
  resolveEndpoint: typeof endpointApiKeyForProject = endpointApiKeyForProject,
) {
  const endpoint = await resolveEndpoint(agent, project, undefined, {
    exhaustedRetryCommand: `${PLATFORM_SLUG} agent probe ${name}`,
  })
  const environment: Record<string, string> = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        (entry): entry is [string, string] => entry[1] !== undefined,
      ),
    ),
    ...(agent.env?.() ?? {}),
    ...(await endpoint.resolve()),
    ...(await claudeOAuthTokenEnvironment(agent, project, undefined, {
      exhaustedRetryCommand: `${PLATFORM_SLUG} agent probe ${name}`,
    })),
    BOTTEGA_SCRATCH: scratch,
  }
  // The probe reads this turn's own rollout, so it needs the confined Codex home
  // a run gets rather than the operator home, whose rollout history is unbounded.
  if (harnessCollectsQuotaReadings(agent.harness) && !environment.CODEX_HOME)
    Object.assign(environment, prepareCodexHome(scratch, process.env))
  return { environment, credential: endpoint.credential }
}

function recordProbeCredential(
  recordId: string,
  credential: Awaited<ReturnType<typeof endpointApiKeyForProject>>['credential'],
): void {
  if (!credential) return
  writableDb()
    .query(
      `UPDATE run SET credential_id=?,credential_payer=?,credential_binding=? WHERE record_id=?`,
    )
    .run(credential.credentialId, credential.payer, credential.binding, recordId)
}

async function drainTransportEvents(events: AsyncIterable<unknown>): Promise<void> {
  try {
    for await (const _event of events) {
      /* consuming the stream lets transports finish their event lifecycle */
    }
  } catch {
    /* event observation never replaces the probe outcome */
  }
}

async function collectTurn(
  input: ProbeTurnInput,
  handle: TransportHandle,
  draining: Promise<void>,
): Promise<TransportResult> {
  const outcome = await withTransportDeadline({
    operation: (async () => {
      await input.transport.prompt(handle, input.prompt)
      return handle.collect()
    })(),
    operationName: `${input.agent.harness} agent probe prompt and collection; inspect harness logs and rerun ${PLATFORM_SLUG} agent probe ${input.name}`,
    timeoutMs: input.agent.timeoutMs,
    onTimeout: () => input.transport.cancel(handle),
  })
  await draining
  return outcome
}

function observedProbeCompactions(
  input: ProbeTurnInput,
  scratchDir: string,
  sessionId: string | null,
): number | null {
  if (input.agent.harness !== 'goose' || !sessionId) return null
  return gooseSessionContextProfile(join(scratchDir, 'goose'), sessionId)?.compactions ?? null
}

/** The run's Codex MCP scope, with the server this turn measures required to be up. */
function probeCodexMcpScope(
  agent: Agent,
  selection: Parameters<typeof codexProjectServersFromSelection>[0],
): CodexMcpScope | null {
  const scope = codexProjectServersFromSelection(selection, agent.name, agent.defaultTransport)
  const minted = scope?.servers[MINTED_SERVER]
  if (!scope || !minted) return scope
  return {
    ...scope,
    servers: { ...scope.servers, [MINTED_SERVER]: { ...minted, required: true } },
  }
}

async function startProbeTransport(
  input: ProbeTurnInput,
  recordId: string,
  started: number,
  environment: Record<string, string>,
  cwd: string,
  scratchDir: string,
) {
  const writingTemporaryDirectory = input.writing
    ? writingRunTempDir(input.writing.scratchDir)
    : null
  if (writingTemporaryDirectory) prepareRunTemp(writingTemporaryDirectory)
  const selection = input.mcp
    ? await workerMcpLaunchSelection({
        usingMcp: true,
        writesJob: true,
        hasProjectTree: true,
        callerCwd: cwd,
        cwd,
        writerProxy: writerProxyRoute(input.agent.harness ?? input.agent.name, 'acp'),
      })
    : null
  return input.transport.start({
    agent: input.agent,
    cwd,
    prompt: input.prompt,
    outPath: join(input.scratch, `${input.id}.out`),
    schemaPath: input.schema,
    model: input.agent.model,
    modelExplicit: true,
    startedAt: started,
    write: true,
    sandbox: 'workspace-write',
    ...(input.transport.name === 'cli' && workerHarnessName(input.agent) === 'codex'
      ? { denyReadPaths: workerDenyReadPaths(null) }
      : {}),
    writingAcp: Boolean(input.writing),
    home: input.writing?.workerHomeDir,
    session: input.session,
    ...(input.writing
      ? {
          srt: srtScope(input.writing.profile, {
            runtimeDir: input.writing.runtimeDir,
            directory: writingTemporaryDirectory!,
          }),
        }
      : {}),
    mcp: input.mcp ?? false,
    projectMcpSelection: selection,
    ...(input.writing
      ? {}
      : codexTransportMcpScope(probeCodexMcpScope(input.agent, selection), [scratchDir])),
    env: environment,
    onWarning: (message: string) => recordRunWarning(recordId, message),
  })
}

function recordProbeOutcome(recordId: string, started: number, outcome: TransportResult): void {
  writableDb()
    .query(
      `UPDATE run SET status=?,latency_ms=?,exit_code=?,output_bytes=?,error=?,
                      quota_account_id=?,quota_used_percent_start=?,quota_used_percent_end=?,
                      quota_window_minutes=?,quota_resets_at=? WHERE record_id=?`,
    )
    .run(
      outcome.status === 'ok' ? 'ok' : 'failed',
      Date.now() - started,
      outcome.status === 'ok' ? 0 : 1,
      Buffer.byteLength(outcome.output),
      outcome.status === 'ok' ? null : outcome.output,
      ...quotaReadingsColumnValues(outcome.quotaReadings ?? EMPTY_QUOTA_READINGS),
      recordId,
    )
}

async function runStartedProbeTurn(
  input: ProbeTurnInput,
  handle: TransportHandle,
  recordId: string,
  started: number,
  scratchDir: string,
): Promise<ProbeTurnResult> {
  const draining = drainTransportEvents(handle.events())
  try {
    const outcome = await collectTurn(input, handle, draining)
    recordProbeOutcome(recordId, started, outcome)
    return {
      ...outcome,
      sessionId: outcome.sessionId,
      loadSessionAdvertised: handle.loadSessionAdvertised === true,
      compactions: observedProbeCompactions(input, scratchDir, outcome.sessionId),
    }
  } finally {
    try {
      handle.kill(9)
    } catch {
      /* exited */
    }
    void draining
  }
}

/** Start through the selected transport, collect, and persist the turn outcome. */
export async function runProbeTurn(input: ProbeTurnInput): Promise<ProbeTurnResult> {
  const started = Date.now()
  const recordId = insertProbeTurn(input, started)
  const cwd = probeCwd(input)
  const scratchDir = probeScratchDir(input)
  try {
    // A refused probe environment must record a failed probe turn, not escape
    // with the row left 'running'.
    const { environment, credential } = await resolvedProbeEnvironment(
      input.name,
      input.agent,
      scratchDir,
      input.project ?? null,
      input.resolveEndpoint,
    )
    recordProbeCredential(recordId, credential)
    Object.assign(environment, input.environment)
    if (input.writing) environment.HOME = input.writing.workerHomeDir
    const handle = await startProbeTransport(input, recordId, started, environment, cwd, scratchDir)
    return runStartedProbeTurn(input, handle, recordId, started, scratchDir)
  } catch (error) {
    const detail = String((error as Error).message ?? error)
    writableDb()
      .query(`UPDATE run SET status='failed',latency_ms=?,exit_code=1,error=? WHERE record_id=?`)
      .run(Date.now() - started, detail, recordId)
    return {
      status: 'failed',
      output: detail,
      parsed: null,
      events: [] as NormalizedEvent[],
      sessionId: null,
      loadSessionAdvertised: false,
      compactions: null,
    }
  }
}
