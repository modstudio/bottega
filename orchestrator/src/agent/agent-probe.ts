// concern: agent-probe
/** Owns registration capability probes and their persistence. Must not know CLI grammar. */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { which } from 'bun'
import type { ConfigEnvironment } from '../../../shared/config-directory.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { projectRecordIdentityRefusal } from '../config-store/runtime.ts'
import { nowIso, writableDb, writeTransaction } from '../database/db.ts'
import { billingHoldForFailure } from '../failure/failure.ts'
import { JOBS } from '../jobs/jobs.ts'
import { acpHarnessProjectServersConfirmable } from '../mcp/mcp-native-attachment.ts'
import { projectAt, projectsIncludingRetired } from '../project/projects.ts'
import { machineId } from '../record/machine-identity.ts'
import { nextRunNumber } from '../run/run-number.ts'
import { enqueueRunRecord } from '../run/run-outbox.ts'
import { declaredAbilities } from './agent-capability-probe-policy.ts'
import { probeAgentCompacts } from './agent-compaction-probe.ts'
import { runProbeTurn } from './agent-probe-turn.ts'
import {
  type AgentRow,
  agentRows,
  compactionAnswered,
  HARNESSES,
  type Harness,
  type RegistrationProbeResult,
  refreshAgents,
  rowAgent,
  setAgent,
} from './agent-registry.ts'
import { probeAgentResumesInSandbox, resumeCapabilityPolicy } from './agent-resume-probe.ts'
import {
  probeAgentWrites,
  type WritingProbeConfinement,
  type WritingProbeInput,
  type WritingProbePorts,
  writingCapabilityPolicy,
  writingProbePorts,
} from './agent-writing-probe.ts'
import { BUILTIN_AGENTS } from './agents.ts'
import type { Caps } from './capabilities.ts'
import { localReachable } from './model-host.ts'
import { checkOpenRouterKeyBudget, openRouterProbeBudget } from './openrouter-key-budget.ts'
import { providerProjectRequiredRefusal } from './provider-project-refusal.ts'

const REGISTRATION_PROBE_FILE = 'probe.txt'
const REGISTRATION_PROBE_SENTINEL = 'REGISTRATION_PROBE_FILE_OK'

export const AGENT_PROBE_REGISTRATION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['status'],
  properties: { status: { type: 'string', enum: ['ok'] } },
}

export function registrationProbeRequirements(declaredJobs: string[] | null): {
  tool: boolean
  schema: boolean
  mcp: boolean
  resumable: boolean
  file: true
} {
  const needs = { tool: false, schema: false, mcp: false, resumable: false, file: true as const }
  const declared = declaredJobs !== null
  const jobNames = declaredJobs ?? Object.keys(JOBS)
  for (const name of jobNames) {
    const job = JOBS[name]
    if (!job) continue
    if (job.needs.readsRepo) needs.tool = true
    if (job.needs.writesRepo || job.findings) needs.schema = true
    if (job.needs.mcp) needs.mcp = true
    if (job.needs.resumable) needs.resumable = true
  }
  if (!declared) {
    needs.tool = true
    needs.schema = true
    needs.mcp = true
    needs.resumable = true
  }
  return needs
}

/**
 * Whether the probe's MCP turn must run. A goose ACP worker can carry project
 * servers in its session, so it is verified even when its declared jobs never
 * asked for MCP.
 */
export function registrationProbeNeedsMcp(
  needsMcp: boolean,
  declared: boolean,
  harness: string,
): boolean {
  return needsMcp || !declared || acpHarnessProjectServersConfirmable(harness)
}

function namesProbeFile(value: string): boolean {
  const normalized = value.replaceAll('\\', '/')
  return (
    normalized === REGISTRATION_PROBE_FILE ||
    normalized.endsWith(`/${REGISTRATION_PROBE_FILE}`) ||
    new RegExp(`(?:^|[\\s"'/])${REGISTRATION_PROBE_FILE.replace('.', '\\.')}(?:$|[\\s"'])`).test(
      normalized,
    )
  )
}

/** True when a named read of the probe file is evidenced, or the exact sentinel is the successful output and no read-kind event exists. */
export function registrationProbeReadsRepo(
  events: import('../transport/transport.ts').NormalizedEvent[],
  output: string,
): boolean {
  const reads = events.filter(
    (event): event is Extract<(typeof events)[number], { kind: 'tool' }> =>
      event.kind === 'tool' && event.toolKind === 'read',
  )
  if (reads.length) {
    const namesFile = (event: (typeof reads)[number]) =>
      namesProbeFile(event.target ?? '') || namesProbeFile(event.title)
    if (!reads.some(namesFile)) return false
    const completed = reads.filter((event) => event.status === 'completed' && namesFile(event))
    if (completed.length) {
      return (
        completed.some(
          (event) =>
            typeof event.result === 'string' && event.result.includes(REGISTRATION_PROBE_SENTINEL),
        ) || output.includes(REGISTRATION_PROBE_SENTINEL)
      )
    }
  }
  return output.includes(REGISTRATION_PROBE_SENTINEL)
}

export function recordAgentProbe(name: string, result: RegistrationProbeResult): void {
  const row = agentRows().find((candidate) => candidate.name === name)
  if (!row) throw new Error(`unknown agent "${name}"`)
  const prior = JSON.parse(row.caps) as Caps & { contextTokens?: number | null }
  const writing = writingCapabilityPolicy(row.transport, result.writing?.ok)
  const resuming = resumeCapabilityPolicy(row.transport, result.resuming?.ok)
  const caps = {
    ...prior,
    ...(result.tool.ok !== null ? { readsRepo: result.tool.ok } : {}),
    ...(result.schema.ok !== null ? { schema: result.schema.ok } : {}),
    ...(result.mcp?.verifiable != null ? { mcp: result.mcp.verifiable } : {}),
    ...(result.file?.ok != null ? { replyFile: result.file.ok } : {}),
    ...(compactionProbeApplies(row) && compactionAnswered(result)
      ? { compacts: result.compaction.ok }
      : {}),
    ...(writing.writesRepo !== null ? { writesRepo: writing.writesRepo } : {}),
    ...(resuming.resumable !== null ? { resumable: resuming.resumable } : {}),
    ...declaredAbilities(BUILTIN_AGENTS[row.harness]?.caps, row),
    ...(result.contextTokens !== null ? { contextTokens: result.contextTokens } : {}),
  }
  writableDb()
    .query('UPDATE agent SET caps=?,probed_at=?,probe_result=? WHERE name=?')
    .run(JSON.stringify(caps), nowIso(), JSON.stringify(result), name)
  if (name === 'qwen36-goose' && result.ok) {
    writableDb()
      .query(`UPDATE agent SET enabled=0,disabled_reason=? WHERE name='qwen36-qwencli'`)
      .run('retired bespoke driver; qwen36-goose passed registration probe')
  }
  refreshAgents()
}

export function carryRegistrationProbeAudit(
  previous: Pick<RegistrationProbeResult, 'capacityLossAllowed'> | null,
  fresh: RegistrationProbeResult,
): RegistrationProbeResult {
  return previous?.capacityLossAllowed
    ? { ...fresh, capacityLossAllowed: previous.capacityLossAllowed }
    : fresh
}

/** Record the overall successful registration probe as operational availability evidence. */
export function recordSuccessfulRegistrationProbe(name: string): void {
  const row = agentRows().find((candidate) => candidate.name === name)
  if (!row) throw new Error(`unknown agent "${name}"`)
  const prompt = 'registration probe passed'
  const database = writableDb()
  const runId = newRecordId()
  const finishedAt = nowIso()
  writeTransaction(() => {
    database
      .query(
        `INSERT INTO run
         (record_id,number,started_at,agent,job,prompt_sha,prompt_bytes,prompt_head,probe,status,latency_ms,exit_code,output_bytes,model,transport)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        runId,
        nextRunNumber(database),
        finishedAt,
        name,
        'agent-probe',
        createHash('sha256').update(prompt).digest('hex'),
        Buffer.byteLength(prompt),
        prompt,
        1,
        'ok',
        0,
        0,
        0,
        row.model,
        row.transport,
      )
    enqueueRunRecord(database, runId, machineId(), finishedAt)
  }, database)
}

/** Prove capabilities before routing spends a worktree discovering them. */
export type AgentProbeInputs = {
  path?: string
  environment: ConfigEnvironment
  fresh?: boolean
  cwd?: string
}

async function recordBudgetProbe(
  name: string,
  row: AgentRow,
  result: RegistrationProbeResult,
  project: import('../project/projects.ts').Project | null,
): Promise<RegistrationProbeResult> {
  const projection = openRouterProbeBudget(
    await checkOpenRouterKeyBudget(
      {
        baseUrl: row.base_url,
        apiKeySecret: row.api_key_secret,
        billing: row.billing,
        provider: row.provider,
      },
      project,
    ),
  )
  const checked = {
    ...result,
    ...(projection.budget ? { budget: projection.budget } : {}),
    billingHold: projection.billingHold,
    ...(projection.refusal ? { refusal: projection.refusal } : {}),
  }
  recordAgentProbe(name, checked)
  if (checked.billingHold) {
    const hold = billingHoldForFailure('billing', name, checked.refusal)!
    setAgent(name, { enabled: false, reason: hold.disabledReason })
  }
  return checked
}

/**
 * Whether a stored probe already answers every capability the declared jobs
 * need. A stored result whose MCP turn was skipped carries no MCP verdict, so
 * it is never reused once the MCP turn is required: otherwise re-probing a
 * goose row keeps returning the cached row and `caps.mcp` never changes.
 */
export function registrationProbeCacheReusable(
  transport: 'cli' | 'acp',
  previous: RegistrationProbeResult | null,
  replyFile: boolean | undefined,
  resumableRequired: boolean,
  mcpRequired: boolean,
  compactionRequired = false,
): boolean {
  return Boolean(
    previous?.ok === true &&
      previous.file?.ok === true &&
      replyFile === true &&
      writingCapabilityPolicy(transport, previous.writing?.ok).jobSuccess &&
      (!resumableRequired || resumeCapabilityPolicy(transport, previous.resuming?.ok).jobSuccess) &&
      (!mcpRequired || previous.mcp?.verifiable === true) &&
      (!compactionRequired || compactionAnswered(previous)),
  )
}

function compactionProbeApplies(row: Pick<AgentRow, 'harness'>): boolean {
  return row.harness === 'goose'
}

function registrationProbeShouldUseCache(
  fresh: boolean | undefined,
  row: AgentRow,
  previous: RegistrationProbeResult | null,
  resumableRequired: boolean,
  mcpRequired: boolean,
  compactionRequired: boolean,
): boolean {
  if (fresh) return false
  const priorCaps = JSON.parse(row.caps) as Caps
  return registrationProbeCacheReusable(
    row.transport,
    previous,
    priorCaps.replyFile,
    resumableRequired,
    mcpRequired,
    compactionRequired,
  )
}

async function registrationResumeProbe(input: {
  transport: 'cli' | 'acp'
  probeInput: WritingProbeInput
  ports: WritingProbePorts
  runOne: (
    prompt: string,
    confinement: WritingProbeConfinement,
    session?: string,
  ) => ReturnType<typeof runProbeTurn>
}) {
  return probeAgentResumesInSandbox(
    input.probeInput,
    input.ports,
    randomUUID(),
    ({ prompt, session }, confinement) => input.runOne(prompt, confinement, session),
  )
}

async function registrationWriterCapabilities(input: {
  transport: 'cli' | 'acp'
  scratch: string
  agent: import('./agents.ts').Agent
  path?: string
  environment: ConfigEnvironment
  runOne: (
    id: string,
    prompt: string,
    confinement: WritingProbeConfinement,
    session?: string,
  ) => ReturnType<typeof runProbeTurn>
}) {
  const probeInput = {
    transport: input.transport,
    scratch: input.scratch,
    agent: input.agent,
    path: input.path,
    environment: input.environment,
    registeredProjects: projectsIncludingRetired(writableDb()),
  }
  const ports = writingProbePorts(({ prompt, ...confinement }) =>
    input.runOne('writing', prompt, confinement),
  )
  return {
    writing: await probeAgentWrites(probeInput, ports),
    resuming: await registrationResumeProbe({
      transport: input.transport,
      probeInput,
      ports,
      runOne: (prompt, confinement, session) =>
        input.runOne('resuming', prompt, confinement, session),
    }),
  }
}

async function probeContextWindow(row: AgentRow, prior: Caps & { contextTokens?: number | null }) {
  let contextTokens = Object.hasOwn(prior, 'contextTokens') ? (prior.contextTokens ?? null) : null
  let contextSource: RegistrationProbeResult['contextSource'] = contextTokens ? 'declared' : null
  if (row.base_url) {
    const health = await localReachable(4000, row.base_url)
    if (health.contextTokens) {
      contextTokens = health.contextTokens
      contextSource = 'harness'
    }
  }
  return { contextTokens, contextSource }
}

type ProbeTurn = Awaited<ReturnType<typeof runProbeTurn>>
type RegistrationProbeRunner = (
  id: string,
  prompt: string,
  schema?: string,
  mcp?: boolean,
  writing?: WritingProbeConfinement,
  session?: string,
  environment?: Record<string, string>,
) => Promise<ProbeTurn>

function registrationProbeRunner(input: {
  name: string
  scratch: string
  agent: import('./agents.ts').Agent
  transport: import('../transport/transport.ts').AgentTransport
  project: import('../project/projects.ts').Project | null
}): RegistrationProbeRunner {
  return (id, prompt, schema, mcp = false, writing, session, environment) =>
    runProbeTurn({ ...input, id, prompt, schema, mcp, writing, session, environment })
}

async function registrationCompactionProbe(applies: boolean, runOne: RegistrationProbeRunner) {
  if (!applies) return undefined
  return probeAgentCompacts(({ prompt, session, environment }) =>
    runOne('compaction', prompt, undefined, false, undefined, session, environment),
  )
}

/** Run the MCP step only for a row that must prove MCP; the skip keeps its recorded wording. */
async function registrationMcpProbeTurn(
  runOne: (
    id: string,
    prompt: string,
    schema: string | undefined,
    mcp: boolean,
  ) => Promise<ProbeTurn>,
  required: boolean,
): Promise<ProbeTurn> {
  if (!required) {
    return {
      status: 'ok',
      output: 'skipped: not required for declared jobs',
      parsed: null,
      events: [],
      sessionId: null,
      loadSessionAdvertised: false,
      compactions: null,
    }
  }
  return runOne('mcp', 'Call the ping MCP tool and reply with exactly its result.', undefined, true)
}

function strictFileMatches(
  schemaPath: string,
  value: unknown,
  matches: typeof import('../transport/transport.ts').valueMatchesStrictSchema,
): boolean {
  return matches(JSON.parse(readFileSync(schemaPath, 'utf8')), value).ok
}

function registrationProbeScratch(): { scratch: string; schemaPath: string } {
  const scratch = mkdtempSync(join(process.env.TMPDIR ?? '/tmp', 'orch-agent-probe-'))
  mkdirSync(join(scratch, 'repo'))
  writeFileSync(join(scratch, 'repo', REGISTRATION_PROBE_FILE), `${REGISTRATION_PROBE_SENTINEL}\n`)
  const schemaPath = join(scratch, 'schema.json')
  writeFileSync(schemaPath, JSON.stringify(AGENT_PROBE_REGISTRATION_SCHEMA))
  return { scratch, schemaPath }
}

function probeRowAndProject(name: string, inputs: AgentProbeInputs) {
  const row = agentRows().find((candidate) => candidate.name === name)
  if (!row) throw new Error(`unknown agent "${name}"`)
  const project = projectAt(inputs.cwd ?? process.cwd())
  assertProviderProbeProject(row, project)
  return { row, project }
}

function assertProviderProbeProject(
  row: Pick<AgentRow, 'provider'>,
  project: import('../project/projects.ts').Project | null,
): void {
  if (!row.provider?.trim()) return
  if (!project) throw new Error(providerProjectRequiredRefusal())
  if (!project.recordId) throw new Error(projectRecordIdentityRefusal(project.name))
}

export async function probeAgent(
  name: string,
  inputs: AgentProbeInputs,
): Promise<RegistrationProbeResult> {
  const { row, project } = probeRowAndProject(name, inputs)
  const previous = row.probe_result ? JSON.parse(row.probe_result) : null
  const declared = row.jobs ? (JSON.parse(row.jobs) as string[]) : null
  const needs = registrationProbeRequirements(declared)
  const mcpProbeRequired = registrationProbeNeedsMcp(needs.mcp, declared !== null, row.harness)
  const compactionApplies = compactionProbeApplies(row)
  if (
    registrationProbeShouldUseCache(
      inputs.fresh,
      row,
      previous,
      needs.resumable,
      mcpProbeRequired,
      compactionApplies,
    )
  )
    return recordBudgetProbe(name, row, previous as RegistrationProbeResult, project)
  if (!HARNESSES.includes(row.harness as Harness))
    throw new Error(`legacy agent "${name}" has no runnable harness`)
  const agent = rowAgent(row)
  if (which(agent.bin, { PATH: inputs.path }) === null)
    throw new Error(`${agent.harness} harness is not installed`)
  const { scratch, schemaPath } = registrationProbeScratch()
  const { transportFor, valueMatchesStrictSchema } = await import('../transport/transport.ts')
  const { mintStdioPingServer, mcpToolCallsObservable } = await import('../mcp/mcp-probe.ts')
  mintStdioPingServer(join(scratch, 'repo'))
  const transport = transportFor(agent.defaultTransport)
  const runOne = registrationProbeRunner({ name, scratch, agent, transport, project })
  const reply = await runOne('reply', 'Reply with exactly: ok')
  const tool = needs.tool
    ? await runOne(
        'tool',
        `Read ${REGISTRATION_PROBE_FILE} with a file tool and reply with exactly its contents.`,
      )
    : {
        status: 'ok' as const,
        output: 'skipped: not required for declared jobs',
        events: [] as import('../transport/transport.ts').NormalizedEvent[],
      }
  const replyPath = join(scratch, 'reply.json')
  rmSync(replyPath, { force: true })
  const structured = await runOne(
    'schema',
    needs.schema
      ? 'Write {"status":"ok"} to $BOTTEGA_SCRATCH/reply.json, then return a final message using the supplied schema.'
      : 'Write {"status":"ok"} to $BOTTEGA_SCRATCH/reply.json, then reply with exactly: ok',
    needs.schema ? schemaPath : undefined,
  )
  const mcpRun = await registrationMcpProbeTurn(runOne, mcpProbeRequired)
  const compaction = await registrationCompactionProbe(compactionApplies, runOne)
  const { writing, resuming } = await registrationWriterCapabilities({
    transport: row.transport,
    scratch,
    agent,
    path: inputs.path,
    environment: inputs.environment,
    runOne: (id, prompt, writing, session) =>
      runOne(id, prompt, undefined, false, writing, session),
  })
  const writingPolicy = writingCapabilityPolicy(row.transport, writing.ok)
  const resumingPolicy = resumeCapabilityPolicy(row.transport, resuming.ok)
  const parsedSchema = (() => {
    try {
      return JSON.parse(structured.parsed?.text ?? structured.output)
    } catch {
      return null
    }
  })()
  const fileOutput = existsSync(replyPath) ? readFileSync(replyPath, 'utf8') : ''
  const parsedFile = (() => {
    try {
      return JSON.parse(fileOutput)
    } catch {
      return null
    }
  })()
  const prior = JSON.parse(row.caps) as Caps & { contextTokens?: number | null }
  const previousProbe = row.probe_result ? JSON.parse(row.probe_result) : null
  const attempts = Array.isArray(previousProbe?.attempts) ? previousProbe.attempts : []
  const { contextTokens, contextSource } = await probeContextWindow(row, prior)
  const mcpVerifiable = mcpProbeRequired ? mcpToolCallsObservable(mcpRun.events) : null
  const replyOk = reply.status === 'ok' && reply.output.trim().toLowerCase() === 'ok'
  const toolOk = needs.tool
    ? tool.status === 'ok' && registrationProbeReadsRepo(tool.events, tool.output)
    : null
  const schemaOk = needs.schema ? structured.status === 'ok' && parsedSchema?.status === 'ok' : null
  const fileOk = strictFileMatches(schemaPath, parsedFile, valueMatchesStrictSchema)
  const perJob = Object.fromEntries(
    Object.keys(JOBS).map((jobName) => {
      const job = JOBS[jobName]
      return [
        jobName,
        {
          reply: replyOk,
          ...(job?.needs.readsRepo ? { tool: toolOk } : {}),
          ...(job?.needs.writesRepo || job?.findings ? { schema: schemaOk } : {}),
          ...(job?.needs.writesRepo ? { writing: writingPolicy.jobSuccess } : {}),
          ...(job?.needs.resumable ? { resuming: resumingPolicy.jobSuccess } : {}),
          ...(job?.needs.mcp ? { mcp: mcpVerifiable } : {}),
        },
      ]
    }),
  )
  const result: RegistrationProbeResult = carryRegistrationProbeAudit(previousProbe, {
    harness: row.harness,
    ok: false,
    reply: { ok: replyOk, output: reply.output },
    tool: {
      // ACP reports the harness tool lifecycle separately from its final prose.
      // Goose emits an empty final message after a successful read, so the
      // sentinel may live in the tool result rather than the echoed reply.
      // Any completed tool is not enough: the read must target the probe file
      // and the exact sentinel must appear in that result or the final reply.
      ok: toolOk,
      output: tool.output,
      toolEvents: tool.events.filter((e) => e.kind === 'tool').length,
      statuses: tool.events.filter((e) => e.kind === 'tool').map((e) => e.status ?? 'unknown'),
    },
    schema: { ok: schemaOk, output: structured.output },
    file: { ok: fileOk, output: fileOutput },
    mcp: { verifiable: mcpVerifiable, output: mcpRun.output },
    compaction,
    writing,
    resuming,
    jobs: perJob,
    contextTokens,
    contextSource,
    ...(attempts.length ? { attempts } : {}),
  })
  // Cloud agents declare no ceiling deliberately (canon: not the binding
  // constraint here); only a local endpoint must report its window.
  result.ok =
    result.reply.ok &&
    (!needs.tool || toolOk === true) &&
    fileOk === true &&
    (!needs.schema || schemaOk === true) &&
    (!needs.mcp || mcpVerifiable === true) &&
    writingPolicy.jobSuccess &&
    (!needs.resumable || resumingPolicy.jobSuccess) &&
    (contextTokens !== null || !row.base_url)
  return recordBudgetProbe(name, row, result, project)
}
