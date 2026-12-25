import type { Database } from 'bun:sqlite'
import { existsSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { pidAlive } from '../../../shared/process-identity.ts'
import { resolveRunsDirectory } from '../../../shared/state-directory.ts'
import {
  persistedRunArtifactPath,
  rewriteFilesWrittenPaths,
  rewriteScratchDirPaths,
  runScratchReplyPath,
} from '../artifact-paths.ts'
import { retainedBranchPruneCommand, retainedBranchReason } from '../close/retained-branch.ts'
import { FAILS_OVER, failoverRefused } from '../failure/failure.ts'
import { parseMcpProbe } from '../mcp/mcp-probe.ts'
import { failureReason, outcomeOf } from '../outcome.ts'
import { openRunChainRoots } from '../run/question-open.ts'
import { CURRENT_RUN_MEMBER_JOIN_SQL } from '../run/run-chain.ts'
import { HARNESS_EXECUTOR } from '../run/run-executor.ts'
import { classifyRunIdentifier, resolveRunIdentifier } from '../run/run-identifier.ts'
import type { ObservedDeadRun } from '../run/run-liveness.ts'
import type { FocusedTestExecutionObservation } from '../run/run-test-outcome.ts'
import { refusalScoreGuidance } from '../score/refusal-guidance.ts'
import {
  declaredExpectFailProbeLines,
  observedTestsLine,
  TRUNCATED_TRANSCRIPT_BYTES,
  visibleTranscriptText,
} from './result-output.ts'
import { type RunArtifactWaitRow, runArtifactsPublishing } from './run-artifact-wait-adapter.ts'
import { presentWorkerCheckResult } from './worker-check-presentation.ts'
export const COLLECTION_COMMANDS = new Set(['result', 'wait'])

const THIN_OUTPUT_BYTES = 1024
const THIN_OUTPUT_LATENCY_MS = 5 * 60_000

function currentMemberQuery(head: string, tail: string): string {
  return `${head}\n${CURRENT_RUN_MEMBER_JOIN_SQL}\n${tail}`
}

/** A reader-facing suspicion only: this never enters status, scoring, or routing. */
export function thinOutputWarning(row: {
  job: string
  status: string
  latency_ms: number | null
  probe: number
  writesRepo: boolean
  output_path: string | null
}): string | null {
  if (
    row.status !== 'ok' ||
    row.probe ||
    row.latency_ms === null ||
    row.latency_ms <= THIN_OUTPUT_LATENCY_MS ||
    row.writesRepo ||
    !row.output_path ||
    !existsSync(row.output_path)
  )
    return null
  if (process.env.BOTTEGA_TEST_THIN_OUTPUT_UNLINK_BEFORE_STAT === row.output_path) {
    unlinkSync(row.output_path)
  }
  let bytes: number
  try {
    bytes = statSync(row.output_path).size
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  if (bytes >= THIN_OUTPUT_BYTES) return null
  return (
    `thin: ${bytes} B after ${dur(row.latency_ms).replaceAll(' ', '')} — ` +
    'check whether the run stopped at a blocker'
  )
}

export type FailoverAttempt = {
  rootId: string
  record_id: string
  agent: string
  status: string
  error: string | null
  failure_kind: string | null
  exit_code: number | null
}
type CollectedRunRow = {
  number: number
  record_id: string
  agent: string
  job: string
  status: string
  latency_ms: number | null
  vendor_tokens: number | null
  output_path: string | null
  error: string | null
  failure_kind: string | null
  exit_code: number | null
  parent_run_record_id: string | null
  evidence_excluded: string | null
  base_commit: string | null
  cwd: string | null
  mcp: number | null
  mcp_server: string | null
  mcp_connected: number | null
  mcp_error: string | null
  mcp_probe: string | null
  review_provenance: string | null
  provenance_status: string | null
  worktree: string | null
  branch: string | null
  minted_branch: string | null
  tests_ran: number | null
  tests_passed: number | null
  tests_claim_disagrees: number | null
  executor: string
  outside_worktree_writes: string | null
  result_member_record_id: string
  reply_head: string | null
  reply_tree: string | null
}

type RecordedResidue = { path: string; reason: string }

function recordedResidue(value: string | null): RecordedResidue[] {
  if (!value) return []
  try {
    const parsed = JSON.parse(value) as unknown
    return Array.isArray(parsed)
      ? parsed.filter((item): item is RecordedResidue =>
          Boolean(
            item &&
              typeof item === 'object' &&
              typeof (item as RecordedResidue).path === 'string' &&
              typeof (item as RecordedResidue).reason === 'string',
          ),
        )
      : []
  } catch {
    return []
  }
}

function presentRecordedResidue(
  row: Pick<CollectedRunRow, 'outside_worktree_writes'>,
  presentation: CollectResultPresentation,
): void {
  for (const item of recordedResidue(row.outside_worktree_writes))
    presentation.error(`left outside its tree: ${item.path} (${item.reason})`)
}

type AskingResolution =
  | { state: 'open'; rootId: string }
  | { state: 'running'; rootId: string; runningId: string }
  | { state: 'recoverable'; rootId: string }

function presentObservedTests(
  row: Pick<CollectedRunRow, 'record_id' | 'tests_ran' | 'tests_passed' | 'tests_claim_disagrees'>,
  presentation: CollectResultPresentation,
  declaredProbes: (runRecordId: string) => readonly FocusedTestExecutionObservation[],
): void {
  const line = observedTestsLine({
    ran: row.tests_ran,
    passed: row.tests_passed,
    claimDisagrees: row.tests_claim_disagrees,
  })
  if (line) presentation.error(line)
  for (const probeLine of declaredExpectFailProbeLines(declaredProbes(row.record_id))) {
    presentation.error(probeLine)
  }
}

/** Resolve what an `asking` status means across the whole conversation. */
async function resolveAskings(
  database: Database,
  runIds: readonly string[],
): Promise<Map<string, AskingResolution>> {
  if (!runIds.length) return new Map()
  const members = database
    .query<{ record_id: string; parent_run_record_id: string | null }, string[]>(
      `SELECT record_id,parent_run_record_id FROM run
       WHERE record_id IN (${runIds.map(() => '?').join(',')})`,
    )
    .all(...runIds)
  const rootsByRun = new Map(
    members.map((member) => [member.record_id, member.parent_run_record_id ?? member.record_id]),
  )
  for (const runId of runIds) if (!rootsByRun.has(runId)) throw new Error(`no run ${runId}`)
  const roots = [...new Set(rootsByRun.values())]
  const openRoots = await openRunChainRoots(database, roots)
  const runningByRoot = new Map<string, string>()
  const running = database
    .query<{ record_id: string; root_id: string }, string[]>(
      `SELECT record_id,COALESCE(parent_run_record_id,record_id) root_id FROM run
       WHERE COALESCE(parent_run_record_id,record_id) IN (${roots.map(() => '?').join(',')})
         AND status='running' ORDER BY turn DESC,number DESC`,
    )
    .all(...roots)
  for (const row of running)
    if (!runningByRoot.has(row.root_id)) runningByRoot.set(row.root_id, row.record_id)
  return new Map(
    runIds.map((runId) => {
      const rootId = rootsByRun.get(runId)!
      const runningId = runningByRoot.get(rootId)
      const resolution: AskingResolution = openRoots.has(rootId)
        ? { state: 'open', rootId }
        : runningId
          ? { state: 'running', rootId, runningId }
          : { state: 'recoverable', rootId }
      return [runId, resolution]
    }),
  )
}

async function resolveAsking(database: Database, runId: string): Promise<AskingResolution> {
  return (await resolveAskings(database, [runId])).get(runId)!
}

/**
 * Whether a failed run can still gain an automatic failover successor.
 *
 * Only these kinds fail over at all, and a recorded refusal is the one durable
 * answer that none will follow — both owned by `failure.ts`. `resolveFailover`'s
 * settling and the run listing's failover watch both ask this here, so neither
 * restates the kinds or the refusal wording to reach its own verdict.
 */
export function mayStillFailOver(row: {
  status: string
  failure_kind: string | null
  error: string | null
}): boolean {
  return (
    row.status === 'failed' &&
    row.failure_kind !== null &&
    (FAILS_OVER as readonly string[]).includes(row.failure_kind) &&
    !failoverRefused(row.error)
  )
}

export type FailoverSuccessor = {
  record_id: string
  number: number
  agent: string
}

/**
 * The automatic failover successor each of these runs has claimed, in one read.
 *
 * The lowest-numbered successor wins, which is the one the closing run started
 * first. `run_automatic_failover_retry` serves the retry target and ordering.
 */
export function failoverSuccessors(
  database: Database,
  recordIds: string[],
): Map<string, FailoverSuccessor> {
  const successors = new Map<string, FailoverSuccessor>()
  if (!recordIds.length) return successors
  const marks = recordIds.map(() => '?').join(',')
  const rows = database
    .query<FailoverSuccessor & { retry_of_record_id: string }, string[]>(
      `SELECT retry_of_record_id, record_id, number, agent
         FROM run INDEXED BY run_automatic_failover_retry
        WHERE automatic_failover = 1 AND retry_of_record_id IN (${marks})
        ORDER BY number`,
    )
    .all(...recordIds)
  for (const row of rows) {
    if (successors.has(row.retry_of_record_id)) continue
    successors.set(row.retry_of_record_id, {
      record_id: row.record_id,
      number: row.number,
      agent: row.agent,
    })
  }
  return successors
}

/** Resolve conversation turns backward, then failover successors forward. */
export function resolveFailover(
  database: Database,
  requestedId: string,
): {
  requestedId: string
  attempts: FailoverAttempt[]
  finalId: string
  settling: boolean
} {
  const member = database
    .query('SELECT record_id, parent_run_record_id FROM run WHERE record_id=?')
    .get(requestedId) as { record_id: string; parent_run_record_id: string | null } | null
  if (!member) throw new Error(`no run ${requestedId}`)
  let rootId = member.parent_run_record_id ?? member.record_id
  for (;;) {
    const root = database
      .query('SELECT retry_of_record_id, automatic_failover FROM run WHERE record_id=?')
      .get(rootId) as { retry_of_record_id: string | null; automatic_failover: number }
    if (!root.retry_of_record_id || !root.automatic_failover) break
    const prior = database
      .query('SELECT record_id, parent_run_record_id FROM run WHERE record_id=?')
      .get(root.retry_of_record_id) as {
      record_id: string
      parent_run_record_id: string | null
    } | null
    if (!prior) break
    const priorRootId = prior.parent_run_record_id ?? prior.record_id
    const priorLatest = database
      .query(
        `SELECT record_id FROM run WHERE record_id=? OR parent_run_record_id=?
         ORDER BY turn DESC, number DESC LIMIT 1`,
      )
      .get(priorRootId, priorRootId) as { record_id: string }
    if (priorLatest.record_id !== root.retry_of_record_id) break
    rootId = priorRootId
  }

  const attempts: FailoverAttempt[] = []
  for (;;) {
    const latest = database
      .query(
        `SELECT record_id, agent, status, error, failure_kind, exit_code
         FROM run WHERE record_id=? OR parent_run_record_id=?
        ORDER BY turn DESC, number DESC LIMIT 1`,
      )
      .get(rootId, rootId) as Omit<FailoverAttempt, 'rootId'>
    attempts.push({ rootId, ...latest })
    const successor = failoverSuccessors(database, [latest.record_id]).get(latest.record_id)
    if (!successor) break
    rootId = successor.record_id
  }
  const last = attempts.at(-1)!
  const pending = database
    .query('SELECT pid, no_failover FROM run WHERE record_id=?')
    .get(last.record_id) as {
    pid: number | null
    no_failover: number
  }
  const workerAlive = pidAlive(pending.pid)
  const settling = mayStillFailOver(last) && !pending.no_failover && workerAlive
  return { requestedId, attempts, finalId: last.record_id, settling }
}

export function failoverSummary(attempts: FailoverAttempt[]): string {
  if (attempts.length < 2) return ''
  const deaths = attempts
    .slice(0, -1)
    .map(
      (attempt) =>
        `${attempt.agent} died (${attempt.failure_kind ?? attempt.status}: ` +
        `${(attempt.error ?? 'no error recorded').replace(/\s+/g, ' ').trim()})`,
    )
  const final = attempts.at(-1)!
  const handoff =
    final.status === 'ok'
      ? `${final.agent} answered`
      : `${final.agent} took over and ended ${final.status}`
  return `failover: ${deaths.join('; ')}; ${handoff}`
}

function dur(ms: number | null | undefined): string {
  if (ms == null) return '—'
  const t = ms / 1000
  if (t < 60) return `${t.toFixed(1)}s`
  const m = Math.floor(t / 60)
  if (m < 60) return `${m}m ${String(Math.round(t % 60)).padStart(2, '0')}s`
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`
}

function scoreHint(
  recordId: string,
  jobName: string,
  parent: string | null,
  scoreSuffix: (job: string) => string,
  refusalGuidance: string | null,
): string {
  const target = parent ?? recordId
  return (
    `${PLATFORM_SLUG} score ${target} <none|partial|full> [wrong|mixed|right]` +
    scoreSuffix(jobName) +
    ' --note "..."' +
    (parent ? `   # the whole conversation, not turn ${recordId}` : '') +
    (refusalGuidance ? `\n  ${refusalGuidance}` : '')
  )
}

function collectedScoreHint(
  row: Pick<CollectedRunRow, 'record_id' | 'job' | 'parent_run_record_id'>,
  output: string | null,
  scoreSuffix: (job: string) => string,
): string {
  return scoreHint(
    row.record_id,
    row.job,
    row.parent_run_record_id,
    scoreSuffix,
    refusalScoreGuidance(output, row.job),
  )
}

function evidenceNote(row: { evidence_excluded: string | null }): string {
  return row.evidence_excluded ? `\n  not routing evidence: ${row.evidence_excluded}` : ''
}

function filedNotesNote(runRecordId: string): string {
  const path = join(resolveRunsDirectory(process.env), runRecordId, 'events.jsonl')
  if (!existsSync(path)) return ''
  const notes = readFileSync(path, 'utf8')
    .split('\n')
    .flatMap((line) => {
      try {
        const event = JSON.parse(line) as {
          type?: string
          noteLabel?: unknown
          candidates?: unknown
        }
        if (event.type === 'note' && typeof event.noteLabel === 'string') {
          return [
            {
              noteLabel: event.noteLabel,
              candidateLabels: Array.isArray(event.candidates)
                ? event.candidates.flatMap((candidate) =>
                    candidate &&
                    typeof candidate === 'object' &&
                    typeof (candidate as { label?: unknown }).label === 'string'
                      ? [(candidate as { label: string }).label]
                      : [],
                  )
                : [],
            },
          ]
        }
        return []
      } catch {
        return []
      }
    })
  if (!notes.length) return ''
  return `\n  notes:     ${notes
    .map(
      (note) =>
        `${note.noteLabel}${note.candidateLabels.length ? ` (near ${note.candidateLabels.join(', ')})` : ''}`,
    )
    .join('; ')}`
}

/** The branch this turn actually ran on. */
export function mintedBranchForRun(database: Database, runId: string): string | null {
  const run = database
    .query('SELECT branch, minted_branch FROM run WHERE record_id=?')
    .get(runId) as {
    branch: string | null
    minted_branch: string | null
  } | null
  if (!run) return null
  return run.branch ?? run.minted_branch
}

/**
 * A writer that changed files but authored no commit leaves its branch at the
 * base; close-out then reclaims the tree and the work survives only in the
 * extracted artifacts. Say so, naming only the artifact paths that exist.
 */
export function noCommitNote(
  facts: {
    base_commit: string | null
    branch_kept_tip: string | null
    changed_paths: string | null
  },
  artifactsDir: string | null,
): string {
  if (!facts.branch_kept_tip || facts.branch_kept_tip !== facts.base_commit) return ''
  let changed: unknown = null
  try {
    changed = JSON.parse(facts.changed_paths ?? 'null')
  } catch {
    /* unreadable is not evidence */
  }
  if (!Array.isArray(changed) || !changed.length) return ''
  const copies = artifactsDir
    ? ['uncommitted.patch', 'untracked']
        .map((name) => join(artifactsDir, name))
        .filter((path) => existsSync(path))
    : []
  return (
    `\n  no commit authored: the branch is at its base; the work exists only in ` +
    (copies.length
      ? copies.join(' and ')
      : `no extracted artifact (checked ${artifactsDir ?? 'nothing: the run records no runs directory'})`)
  )
}

/** Branch footer shared by result, wait and follow. */
export function branchNote(database: Database, runId: string): string {
  const branch = mintedBranchForRun(database, runId)
  if (!branch) return ''
  const turn = database
    .query(
      `SELECT record_id, base_commit, branch_kept, branch_kept_tip, changed_paths, prompt_path, repo, launch_key
       FROM run WHERE record_id=?`,
    )
    .get(runId) as
    | (Parameters<typeof noCommitNote>[0] & {
        branch_kept: string | null
        prompt_path: string | null
        repo: string | null
        launch_key: string | null
        record_id: string
      })
    | null
  // Prompts and per-run artifacts share the runs directory; derive it from the
  // row rather than importing the artifact module into the degraded graph.
  const artifacts = turn?.prompt_path ? join(dirname(turn.prompt_path), 'artifacts') : null
  const retained = turn?.branch_kept
  const prune = retained ? retainedBranchPruneCommand(turn.repo, turn.launch_key) : null
  return (
    `\n  branch:    ${branch}${turn ? noCommitNote(turn, artifacts) : ''}` +
    (retained ? `\n  retained:  ${retainedBranchReason(retained)}` : '') +
    (prune ? `\n  prune:     ${prune}` : '')
  )
}

/** Tell the caller how to recover a released writer tree without inspecting lifecycle state. */
export function releasedWritingTreeNote(
  facts: { writingRun: boolean; worktree: string | null },
  runId: string,
): string {
  return facts.writingRun && facts.worktree === null
    ? `\n  open tree:  ${PLATFORM_SLUG} tree open ${runId}`
    : ''
}

function shellArg(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

function mcpNote(row: {
  agent: string
  cwd: string | null
  mcp: number | null
  mcp_server: string | null
  mcp_connected: number | null
  mcp_error: string | null
  mcp_probe: string | null
}): string {
  if (!row.mcp) return ''
  const source = row.mcp_server ?? 'project MCP'
  let note = ''
  if (row.mcp_connected === 1) note = `\n  mcp:       ${source} connected`
  else if (row.mcp_connected === 0 && row.mcp_error?.startsWith('mirror:')) {
    note =
      `\n  mcp:       ${source} NOT CONNECTED — ${row.mcp_error}` +
      '\n  MIRROR — not the live database'
  } else {
    const state = row.mcp_connected === 0 ? 'NOT CONNECTED' : 'UNVERIFIED'
    note = `\n  mcp:       ${source} ${state}`
    if (row.mcp_error) note += ` — ${row.mcp_error}`
  }
  if (row.agent === 'grok' && row.cwd && /folder untrusted/i.test(row.mcp_error ?? '')) {
    note += `\n  trust:     grok --cwd ${shellArg(row.cwd)} --trust`
  }
  const probe = parseMcpProbe(row.mcp_probe)
  if (probe) {
    note += `\n  mcp_probe: ${probe.ok ? 'ok' : 'fail'} ${probe.tool} ${probe.durationMs}ms`
    if (probe.detail) note += ` — ${probe.detail}`
    if (probe.error) note += ` — ${probe.error}`
    if (probe.namesSeen.length) note += `\n  names:     ${probe.namesSeen.join(', ')}`
  }
  return note
}

function partialOutputDocument(
  row: {
    number: number
    record_id: string
    status: string
    failure_kind: string | null
    exit_code: number | null
  },
  output: string,
): string {
  let partialOutput: unknown = output
  try {
    partialOutput = JSON.parse(output)
  } catch {
    /* Preserve non-JSON output as text. */
  }
  return JSON.stringify(
    {
      run: {
        id: row.number,
        record_id: row.record_id,
        status: row.status,
        complete: false,
        failure_kind: row.failure_kind,
        exit_code: row.exit_code,
      },
      partial_output: partialOutput,
    },
    null,
    2,
  )
}

function listResultArtifacts(
  database: Database,
  finalId: string,
  presentation: CollectResultPresentation,
): void {
  const run = database
    .query<{ record_id: string }, [string]>('SELECT record_id FROM run WHERE record_id=?')
    .get(finalId)
  const dir = run ? join(resolveRunsDirectory(process.env), run.record_id, 'artifacts') : ''
  const files: string[] = []
  if (existsSync(dir)) {
    for (const name of readdirSync(dir, { recursive: true })) {
      const path = join(dir, String(name))
      try {
        if (statSync(path).isFile()) files.push(path)
      } catch {
        /* raced */
      }
    }
  }
  if (!files.length) presentation.log('no artifacts')
  else for (const file of files.sort()) presentation.log(file)
}

export function utf8Tail(text: string, bytes: number): string {
  const encoded = Buffer.from(text)
  if (encoded.byteLength <= bytes) return text
  let start = encoded.byteLength - bytes
  while (start < encoded.byteLength && (encoded[start]! & 0xc0) === 0x80) start++
  return encoded.subarray(start).toString('utf8')
}

export type CollectResultPresentation = {
  log(...values: unknown[]): void
  error(...values: unknown[]): void
  exit(code: number): never
}

export function unfinishedResultMessage(
  requested: {
    recordId: string
    number: number
    status: string
    failureKind: string | null
  },
  final: { number: number; status: string },
  attempts: readonly Pick<FailoverAttempt, 'rootId'>[],
  fallback: string,
): string {
  if (
    requested.status === 'failed' &&
    final.status === 'running' &&
    attempts.length >= 2 &&
    attempts[0]!.rootId === requested.recordId
  ) {
    return (
      `run ${requested.number} failed (${requested.failureKind ?? 'unknown'}); ` +
      `its failover successor ${final.number} is still running`
    )
  }
  return fallback
}

function unfinishedResultMessageForRun(
  database: Database,
  requestedId: string,
  final: CollectedRunRow,
  attempts: readonly FailoverAttempt[],
): string {
  const requested = database
    .query<{ number: number; status: string; failure_kind: string | null }, [string]>(
      currentMemberQuery(
        `SELECT requested.number,requested.status,current_run.failure_kind
         FROM run requested
         JOIN run root ON root.record_id=COALESCE(requested.parent_run_record_id,requested.record_id)`,
        'WHERE requested.record_id=?',
      ),
    )
    .get(requestedId)!
  return unfinishedResultMessage(
    {
      recordId: requestedId,
      number: requested.number,
      status: requested.status,
      failureKind: requested.failure_kind,
    },
    { number: final.number, status: final.status },
    attempts,
    `run ${requestedId} (${final.agent}/${final.job}) is still running`,
  )
}

/** A successful run may carry a non-failing outcome note in its error column. */
export function okOutcomeNote(row: { status: string; error: string | null }): string {
  return row.status === 'ok' && row.error ? `\n  ${row.error}` : ''
}

function logOkOutcomeNote(row: { status: string; error: string | null }): void {
  const note = okOutcomeNote(row)
  if (note) console.log(note.slice(1))
}

const consoleCollectResultPresentation: CollectResultPresentation = {
  log: (...values) => console.log(...values),
  error: (...values) => console.error(...values),
  exit: (code) => process.exit(code),
}

function presentCollectedOutput(
  row: {
    number: number
    record_id: string
    agent: string
    status: string
    failure_kind: string | null
    exit_code: number | null
    cwd: string | null
  },
  output: string | null,
  ok: boolean,
  presentation: CollectResultPresentation,
): void {
  if (output === null) return
  const runsRoot = resolveRunsDirectory(process.env)
  if (!ok) {
    if (row.failure_kind === 'truncated') {
      presentation.log('TRUNCATED at the output ceiling — this is the transcript, not a result')
      presentation.log(
        utf8Tail(visibleTranscriptText(row.agent, output), TRUNCATED_TRANSCRIPT_BYTES),
      )
      return
    }
    presentation.error(
      `\n— INCOMPLETE partial output from run ${row.record_id} (${row.status}) follows`,
    )
    presentation.log(
      rewriteScratchDirPaths(partialOutputDocument(row, output), row.record_id, runsRoot),
    )
    return
  }
  presentation.log(
    rewriteScratchDirPaths(
      rewriteFilesWrittenPaths(output, (entry) =>
        persistedRunArtifactPath(row.record_id, runsRoot, entry, row.cwd),
      ) ?? output,
      row.record_id,
      runsRoot,
    ),
  )
}

export async function collectResult(
  database: Database,
  argv: string[],
  scoreSuffix: (job: string) => string = () => '',
  presentation: CollectResultPresentation = consoleCollectResultPresentation,
  writingJob: (job: string, branch: string | null, mintedBranch: string | null) => boolean = () =>
    false,
  declaredProbes: (runRecordId: string) => readonly FocusedTestExecutionObservation[] = () => [],
): Promise<void> {
  const unknown = argv.slice(2).find((arg) => arg !== '--quiet' && arg !== '--artifacts')
  if (unknown) {
    throw new Error(
      `unrecognized argument: ${unknown}\nworking form: ${PLATFORM_SLUG} run result <run-id> [--quiet] [--artifacts]`,
    )
  }
  const identifier = argv[1]
  if (!identifier) throw new Error(`${PLATFORM_SLUG} run result <run-id>`)
  const id = resolveRunIdentifier(database, identifier)
  const chain = resolveFailover(database, id)
  const row = database
    .query(
      currentMemberQuery(
        `SELECT root.record_id, root.number, root.agent, root.job, root.status, root.latency_ms,
            root.vendor_tokens, root.output_path, current_run.error,
            current_run.failure_kind, current_run.exit_code, root.parent_run_record_id,
            root.evidence_excluded, root.base_commit, root.cwd, root.mcp, root.mcp_server,
            root.mcp_connected, root.mcp_error, root.mcp_probe, root.review_provenance,
            root.provenance_status, root.worktree, root.branch, root.minted_branch,
            root.tests_ran, root.tests_passed, root.tests_claim_disagrees, root.executor,
            root.outside_worktree_writes,
            current_run.record_id result_member_record_id,
            current_run.reply_head, current_run.reply_tree
       FROM run root`,
        'WHERE root.record_id = ?',
      ),
    )
    .get(chain.finalId) as CollectedRunRow | null
  if (!row) throw new Error(`no run ${id}`)
  if (argv.includes('--artifacts')) listResultArtifacts(database, chain.finalId, presentation)
  const asking = row.status === 'asking' ? await resolveAsking(database, row.record_id) : null
  const outcome = outcomeOf(row)
  const baseNote = `${row.base_commit ? `\n  base:      ${row.base_commit}` : ''}${row.executor === HARNESS_EXECUTOR ? `\n  executor:  ${row.executor}` : ''}\n  record_id: ${row.record_id}`
  if (!outcome.terminal || chain.settling) {
    presentation.error(unfinishedResultMessageForRun(database, id, row, chain.attempts))
    presentation.exit(2)
  }
  const output = persistedRunOutput(row)
  if (row.review_provenance) {
    try {
      const provenance = JSON.parse(row.review_provenance) as {
        could_not_verify?: string[]
        substitutes?: string[]
      }
      presentation.error(`PROVENANCE${row.provenance_status ? ` (${row.provenance_status})` : ''}`)
      presentation.error(`  could not verify: ${provenance.could_not_verify?.join('; ') || 'none'}`)
      presentation.error(`  substitutes: ${provenance.substitutes?.join('; ') || 'none'}`)
    } catch {
      /* a legacy malformed value remains visible in the raw output */
    }
  }
  presentWorkerCheckResult(database, row, (value) => presentation.error(value))
  presentCollectedOutput(row, output, outcome.ok, presentation)
  presentRecordedResidue(row, presentation)
  presentObservedTests(row, presentation, declaredProbes)
  const chainNote = failoverSummary(chain.attempts)
  if (chainNote) presentation.error(`\n— ${chainNote}`)
  if (asking) {
    presentation.error(
      (asking.state === 'open'
        ? `\n— run ${id} asking — waiting on a ruling: ${PLATFORM_SLUG} question answer ${asking.rootId} ...`
        : asking.state === 'running'
          ? `\n— run ${id} asking — resumed as run ${asking.runningId}, which is still running`
          : `\n— run ${id} asking — recoverable: ${PLATFORM_SLUG} run continue ${asking.rootId}`) +
        baseNote +
        mcpNote(row) +
        filedNotesNote(row.record_id) +
        evidenceNote(row),
    )
    return
  }
  if (!outcome.ok) {
    presentation.error(
      `\n— run ${id} ${row.status}: ${failureReason(row)}` +
        baseNote +
        mcpNote(row) +
        filedNotesNote(row.record_id) +
        evidenceNote(row),
    )
    presentation.exit(1)
  }
  if (!argv.includes('--quiet')) {
    presentation.error(
      `\n— run ${row.number} · ${row.agent} · ${dur(row.latency_ms)}` +
        (row.vendor_tokens !== null
          ? ` · ${row.vendor_tokens.toLocaleString()} vendor tokens`
          : ' · vendor tokens not reported') +
        okOutcomeNote(row) +
        `\n  score it:  ${collectedScoreHint(row, output, scoreSuffix)}` +
        branchNote(database, row.record_id) +
        releasedWritingTreeNote(
          {
            writingRun: writingJob(row.job, row.branch, row.minted_branch),
            worktree: row.worktree,
          },
          row.record_id,
        ) +
        baseNote +
        mcpNote(row) +
        filedNotesNote(row.record_id) +
        evidenceNote(row),
    )
  }
}

/** Read the persisted result text by the same rules as `run result`. */
export function persistedRunOutput(
  row: Pick<CollectedRunRow, 'record_id' | 'output_path' | 'executor'>,
): string | null {
  if (row.output_path && existsSync(row.output_path)) return readFileSync(row.output_path, 'utf8')
  const replyPath = runScratchReplyPath(row.record_id, resolveRunsDirectory(process.env))
  return row.executor === 'harness' && existsSync(replyPath)
    ? readFileSync(replyPath, 'utf8')
    : null
}

const VALUE_FLAGS = new Set(['--timeout'])

export type CollectedWaitRun = {
  requestedId: string
  finalId: string
  status: string
  output: string
  error: string | null
  exitCode: number | null
  failureKind: string | null
  ok: boolean
  line: string
  attempts: FailoverAttempt[]
  observedDead: boolean
}

export type CollectWaitServiceResult =
  | { kind: 'finished'; runs: CollectedWaitRun[] }
  | { kind: 'timed-out'; runs: CollectedWaitRun[]; runningIds: string[] }

type CollectWaitServiceOptions = {
  timeoutMs?: number
  beforePoll?: () => void | number | ObservedDeadRun[] | Promise<void | number | ObservedDeadRun[]>
  onObservedDead?: (run: ObservedDeadRun) => void
  readOutput?: (path: string) => string
  now?: () => number
  sleep?: (milliseconds: number) => Promise<void>
}

const COLLECT_WAIT_DEFAULT_MS = 1800_000

type WaitRow = RunArtifactWaitRow & {
  status: string
  output_path: string | null
  error: string | null
  failure_kind: string | null
  exit_code: number | null
}

function waitRows(database: Database, ids: readonly string[]) {
  return ids.map((requestedId) => {
    const chain = resolveFailover(database, requestedId)
    const row = database
      .query(
        currentMemberQuery(
          `SELECT root.record_id, root.status, root.output_path, root.started_at, root.latency_ms,
                  current_run.error, current_run.failure_kind, current_run.exit_code
             FROM run root`,
          'WHERE root.record_id=?',
        ),
      )
      .get(chain.finalId) as WaitRow
    return { requestedId, row, chain }
  })
}

/** Wait for failover chains and return their terminal records without presenting or exiting. */
export async function collectWaitForRuns(
  database: Database,
  ids: readonly string[],
  options: CollectWaitServiceOptions = {},
): Promise<CollectWaitServiceResult> {
  const timeoutMs = options.timeoutMs ?? COLLECT_WAIT_DEFAULT_MS
  const beforePoll = options.beforePoll ?? (() => {})
  const onObservedDead = options.onObservedDead ?? (() => {})
  const readOutput = options.readOutput ?? ((path: string) => readFileSync(path, 'utf8'))
  const now = options.now ?? Date.now
  const sleep =
    options.sleep ??
    ((milliseconds: number) =>
      new Promise<void>((resolve) => globalThis.setTimeout(resolve, milliseconds)))
  const deadline = now() + timeoutMs
  const observedTerminal = new Set<string>()
  for (;;) {
    const observation = await beforePoll()
    const rows = waitRows(database, ids)
    const askingByRun = await resolveAskings(
      database,
      rows.filter(({ row }) => row.status === 'asking').map(({ row }) => row.record_id),
    )
    const outcomes = rows.map(({ requestedId, row, chain }) => {
      const asking = row.status === 'asking' ? askingByRun.get(row.record_id)! : null
      const outcome =
        asking?.state === 'running'
          ? { terminal: false, ok: false, line: 'running' }
          : asking?.state === 'open'
            ? {
                terminal: true,
                ok: true,
                line: `asking - ${PLATFORM_SLUG} question inbox (or ${PLATFORM_SLUG} question answer ${asking.rootId})`,
              }
            : asking?.state === 'recoverable'
              ? {
                  terminal: true,
                  ok: true,
                  line: `asking - recoverable: ${PLATFORM_SLUG} run continue ${asking.rootId}`,
                }
              : outcomeOf(row)
      return { requestedId, row, chain, outcome }
    })
    if (Array.isArray(observation)) {
      const requestedRows = new Set(outcomes.map(({ row }) => row.record_id))
      for (const dead of observation) {
        if (!requestedRows.has(dead.record_id) || observedTerminal.has(dead.record_id)) continue
        observedTerminal.add(dead.record_id)
        onObservedDead(dead)
      }
    }
    const nowMs = now()
    const running = outcomes.filter(({ row, outcome, chain }) => {
      return (
        runArtifactsPublishing(row, outcome.terminal, nowMs) ||
        (!observedTerminal.has(row.record_id) && (!outcome.terminal || chain.settling))
      )
    })
    const timedOut = nowMs >= deadline
    if (!running.length || timedOut) {
      const runs = outcomes.map(
        ({ requestedId, row, chain, outcome }): CollectedWaitRun => ({
          requestedId,
          finalId: row.record_id,
          status: row.status,
          output: row.output_path && existsSync(row.output_path) ? readOutput(row.output_path) : '',
          error: row.error,
          exitCode: row.exit_code,
          failureKind: row.failure_kind,
          ok: outcome.ok,
          line: outcome.line,
          attempts: chain.attempts,
          observedDead: observedTerminal.has(row.record_id),
        }),
      )
      if (!running.length) return { kind: 'finished', runs }
      return { kind: 'timed-out', runs, runningIds: running.map(({ row }) => row.record_id) }
    }
    await sleep(2000)
  }
}

export async function collectWait(
  database: Database,
  argv: string[],
  beforePoll: () =>
    | void
    | number
    | ObservedDeadRun[]
    | Promise<void | number | ObservedDeadRun[]> = () => {},
): Promise<void> {
  const rest = argv.slice(1)
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!
    if (classifyRunIdentifier(arg)) continue
    if (arg === '--timeout') {
      const value = rest[i + 1]
      if (value === undefined || value.startsWith('--')) {
        throw new Error(
          'argument --timeout needs a value\n' +
            `working form: ${PLATFORM_SLUG} run wait <run-id>... [--timeout SECONDS]`,
        )
      }
      i++
      continue
    }
    throw new Error(
      `unrecognized argument: ${arg}\n` +
        `working form: ${PLATFORM_SLUG} run wait <run-id>... [--timeout SECONDS]`,
    )
  }
  const ids = rest
    .filter((x, i) => classifyRunIdentifier(x) && !VALUE_FLAGS.has(rest[i - 1] ?? ''))
    .map((identifier) => resolveRunIdentifier(database, identifier))
  if (!ids.length) throw new Error(`${PLATFORM_SLUG} run wait <run-id>...`)
  const timeoutAt = argv.indexOf('--timeout')
  const timeoutMs = timeoutAt >= 0 ? Number(argv[timeoutAt + 1]) * 1000 : COLLECT_WAIT_DEFAULT_MS
  const result = await collectWaitForRuns(database, ids, {
    timeoutMs,
    beforePoll,
    onObservedDead: (run) => {
      console.error(
        `run ${run.record_id}: process gone, not terminalised (read-only linked worktree)`,
      )
    },
  })
  if (result.kind === 'timed-out') {
    console.error(
      `still running after ${Math.round(timeoutMs / 1000)}s: ` + result.runningIds.join(', '),
    )
    process.exit(2)
  }
  for (const run of result.runs) {
    if (run.observedDead) continue
    console.log(`${run.requestedId}\t${run.line}`)
    logOkOutcomeNote(run)
    const note = failoverSummary(run.attempts)
    if (note) console.log(`  ${note}`)
    if (!run.ok) {
      console.log(
        `  ${failureReason({
          status: run.status,
          error: run.error,
          failure_kind: run.failureKind,
          exit_code: run.exitCode,
        })}`,
      )
    }
    const branch = branchNote(database, run.finalId)
    if (branch) console.log(branch.slice(1))
  }
  if (result.runs.some((run) => run.observedDead || !run.ok)) process.exit(1)
}

export async function collect(
  database: Database,
  argv: string[],
  beforePoll?: () => void,
): Promise<void> {
  if (argv[0] === 'result') await collectResult(database, argv)
  else if (argv[0] === 'wait') await collectWait(database, argv, beforePoll)
  else throw new Error(`not a collection command: ${argv[0] ?? ''}`)
}
