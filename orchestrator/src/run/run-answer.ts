// concern: run-answer
/**
 * Knows questions, chain authority, rulings, retries, and detached resumed
 * turns. Must not know transports, worktrees, routing, reviews, or the CLI.
 */
import { existsSync, readFileSync } from 'node:fs'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { AnswerWaitingResult } from '../../../shared/orch-contract.ts'
import { pidAlive } from '../../../shared/process-identity.ts'
import { answerRecordShape, assertRecordShape } from '../../../shared/record-shape.ts'
import { AGENTS } from '../agent/agent-registry.ts'
import { callerIdentityRefusal } from '../caller-classification.ts'
import { ANSWER_WORKING_FORMS } from '../cli/args.ts'
import { rulingPrompt } from '../contract/contract.ts'
import { dashboardCapabilityAuthorized } from '../dashboard-capability.ts'
import { callerIdentity, db, writableDb, writeTransaction } from '../database/db.ts'
import { successorReviewLensInputStatusesFromPrompt } from '../database/review-lens-input-artifact.ts'
import { job } from '../jobs/jobs.ts'
import { mcpRequestFromStored } from '../mcp/mcp-preflight.ts'
import { assertOrchestratorProse } from '../prose-service.ts'
import { questionsById } from '../question-store/question-store-read.ts'
import { runQuestionOwnerLive } from '../question-store/run-question-write-guard.ts'
import { RefusalError } from '../refusal-error.ts'
import type { ReviewRole } from '../review/review-role.ts'
import { chainTransport, retryModelForAgent, transportTurns } from '../route/failover.ts'
import { answerRulingRefusal } from '../workflow/autonomy.ts'
import { resolveAnswerRulings } from '../workflow/autonomy-scopes.ts'
import { recordedKeepTreeExemption } from '../worktree/keep-tree-hold.ts'
import { latestCheckpoint, readTaskPointer } from './checkpoint.ts'
import {
  continuationCheckoutForAnswer,
  continuationCheckoutForRetry,
} from './continuation-checkout-service.ts'
import { applyArchitectQuestionAnswers } from './question-answer.ts'
import { restoreOpenQuestionsAfterResumeFailure } from './question-answer-resume-failure.ts'
import { appendQuestionDeliveries } from './question-delivery.ts'
import { pendingQuestionIds } from './question-delivery-pending.ts'
import { openChainQuestions, questionsForRunChain } from './question-open.ts'
import {
  type AnswerChannel,
  QUESTION_DELIVERY_MODE_RESUME,
  QUESTION_DELIVERY_MODE_RETRY,
  QUESTION_DELIVERY_OUTCOME_DELIVERED,
  QUESTION_DELIVERY_OUTCOME_FAILED,
} from './question-vocabulary.ts'
import { answerAttributions } from './ruling-attribution.ts'
import { answerAuthorityDecision } from './run-answer-authority.ts'
import { answerRunLivenessRefusal } from './run-answer-liveness.ts'
import {
  answerResumeUnavailable,
  answerResumeWorker,
  reportAnswerResume,
} from './run-answer-resume.ts'
import {
  type AnsweredQuestion,
  answeredQuestion,
  type TypedAnswerQuestion,
} from './run-answer-typed-value.ts'
import { KEEP_RUN_FILES_DAYS, readDispatchState, runScratchDir } from './run-artifacts.ts'
import {
  adoptRunMutation,
  auditRunMutation,
  authorizeRunMutation,
  type RootAuthority,
  reauthorizeRunMutation,
  runMutationActor,
} from './run-authority.ts'
import {
  continuationInstructionsForFreshRetry,
  continueRun,
  type ContinueRunDependencies,
  type RunControlPresentation,
  refuseEscapedChain,
  reportContinuedRun,
  reportsBeforeFollow,
  resumeLaunchForRoot,
} from './run-control.ts'
import { detach } from './run-dispatch.ts'
import { packedResumePromptWithCarriedAttachments } from './run-resume-prompt.ts'
import {
  previousAttemptTaskPointer,
  renderWritingRetryPrompt,
  retryConversationPath,
  retryTarget,
  retryTransport,
} from './run-retry.ts'
import {
  resolveRetryLaunch,
  resolveRetryTree,
  resolveWritingRetryWorkspace,
  writingRetryResumeOptions,
} from './run-retry-workspace.ts'
import { type RenewTaskClaim, renewTaskClaimBestEffort } from './run-task-claim-renewal.ts'
import { runUiOperatorRefusal } from './run-ui-operator-refusal.ts'
import { assertAgentWorkRun } from './synthetic-lifecycle-job.ts'

type RunAnswerHelpers = {
  argvResumeLimit(agentName: string): number | undefined
  presentation: RunControlPresentation
  dispatch?: typeof detach
  dashboardAuthorized?: () => boolean
  renewTaskClaim?: RenewTaskClaim
  binding?: { cursorRecordId: string; stepSlug: string }
  cursorWorktree?: string | null
  cursorTreeAttribution?: ContinueRunDependencies['cursorTreeAttribution']
}
type RunFlags = { detach: boolean; follow: boolean; quiet: boolean }

const renewAnsweredRunClaim = (helpers: RunAnswerHelpers, row: AnswerRootRow) =>
  renewTaskClaimBestEffort(helpers.renewTaskClaim, row.launch_key, row.session_id, 'answer')

async function finishAnswerMutation(
  skipResume: boolean,
  ownersLive: boolean,
  authority: RootAuthority,
  id: string,
  helpers: RunAnswerHelpers,
  row: AnswerRootRow,
): Promise<void> {
  writeTransaction(() => {
    if (skipResume) db().query("UPDATE run SET status='asking' WHERE record_id=?").run(id)
    if (skipResume || ownersLive) auditRunMutation(authority, 'answer')
  })
  await renewAnsweredRunClaim(helpers, row)
}

function allowsPartialRecordOnly(input: AnswerRunInput, ownersLive: boolean): boolean {
  return Boolean(input.allowPartialRecordOnly && input.recordOnly && !ownersLive)
}

function incompleteRulingsRefusal(
  openCount: number,
  answerCount: number,
  input: AnswerRunInput,
  ownersLive: boolean,
): string | null {
  if (answerCount === openCount || allowsPartialRecordOnly(input, ownersLive)) return null
  return (
    `${openCount} question(s) open but ${answerCount} ruling(s) given. ` +
    'For multiple questions, pass every --q<id> in a single command. ' +
    'A worker resumed with a question unanswered will guess, which is the ' +
    'one thing this is here to prevent.'
  )
}

async function assertAnswersReady(
  openCount: number,
  answers: ReadonlyArray<{ answer: string }>,
  input: AnswerRunInput,
  ownersLive: boolean,
): Promise<void> {
  const incomplete = incompleteRulingsRefusal(openCount, answers.length, input, ownersLive)
  if (incomplete) throw new Error(incomplete)
  await assertOrchestratorProse(
    answers.map((answer) => ({ field: 'answer text', text: answer.answer, prior: null })),
  )
}

function answerResult(
  outcome: AnswerWaitingResult['outcome'],
  runId: string,
  runNumber: number,
  resumedAs: string | null,
): AnswerWaitingResult {
  const resumedNumber =
    resumedAs === null
      ? null
      : (db()
          .query<{ number: number }, [string]>('SELECT number FROM run WHERE record_id=?')
          .get(resumedAs)?.number ?? null)
  return {
    outcome,
    run_record_id: runId,
    run_number: runNumber,
    resumed_record_id: resumedAs,
    resumed_number: resumedNumber,
  } as const
}

export type AnswerRunInput = {
  rulings:
    | string
    | {
        questionId: string
        text: string
        typedValue?: unknown
        fromOperator: boolean
      }[]
  allowPartialRecordOnly?: boolean
  fromOperator: boolean
  channel: AnswerChannel
  recordOnly: boolean
  json: boolean
  flags: RunFlags
  typedValue?: unknown
}
export type AnswerRunReport = {
  result: AnswerWaitingResult
  answeredQuestions: {
    recordId: string
    number: number
    fromOperator: boolean
    taskHolder: string | null
  }[]
}
type OpenQuestion = TypedAnswerQuestion & {
  awaiting_operator_at: string | null
  owner_id: string
  owner_status: string
  owner_pid: number | null
  taskHolder: string | null
}

function questionsNotWaitingRefusal(id: string, questions: OpenQuestion[]): string {
  const remedies = questions
    .filter((q) => !runQuestionOwnerLive(q.owner_status))
    .map(
      (q) =>
        `q${q.number} (run ${q.owner_id}, ${q.owner_status}): ${PLATFORM_SLUG} question close q${q.number} --reason "<why this question is obsolete>"`,
    )
    .join('; ')
  return `run ${id} has questions whose owners are not waiting: ${remedies}. Close each question, then retry ${PLATFORM_SLUG} question answer ${id}`
}

function mixedQuestionOwnerRefusal(
  id: string,
  live: OpenQuestion[],
  stopped: OpenQuestion[],
): string {
  if (stopped.some((question) => !runQuestionOwnerLive(question.owner_status)))
    return questionsNotWaitingRefusal(id, stopped)
  const list = (questions: OpenQuestion[]) =>
    questions.map((q) => `q${q.number} (run ${q.owner_id}, ${q.owner_status})`).join(', ')
  return (
    `run ${id} has questions owned by both live and stopped turns. ` +
    `Live: ${list(live)}. Stopped: ${list(stopped)}. Refusing to rule; inspect the run chain.`
  )
}

type RecordedRuling = { number: number; record_id: string; question: string; answer: string }

function wrongQuestionChain(questionId: string, rootRecordId: string): string {
  return `--q${questionId} belongs to run ${rootRecordId}, not this chain`
}

async function namedQuestionRefusal(questionId: string, runId: string): Promise<string> {
  const named = (await questionsById(db(), [questionId]))[0] as
    | { answered_at: string | null; run_record_id: string; root_id: string }
    | undefined
  if (!named) return `--q${questionId} names no question`
  if (named.root_id !== runId) return wrongQuestionChain(questionId, named.root_id)
  if (named.answered_at) return `--q${questionId} on run ${named.run_record_id} is already closed`
  return `--q${questionId} is not open on this chain`
}

async function collectAnswers(input: {
  runId: string
  open: OpenQuestion[]
  answer: AnswerRunInput
  argvLimit: number | undefined
}): Promise<AnsweredQuestion[]> {
  const rulings = input.answer.rulings
  if (!Array.isArray(rulings)) {
    if (!rulings)
      throw new Error(
        `run ${input.runId} is waiting on ${input.open.length} question(s). ` +
          `Rule with: ${PLATFORM_SLUG} question answer ${input.runId} --q${input.open[0]!.number} "<ruling>", ` +
          'or pass a ruling via --file or stdin.',
      )
    const answer = validatedRuling(rulings, input.answer.fromOperator, input.argvLimit)
    if (input.answer.typedValue !== undefined && input.open.length > 1)
      throw new Error('--value requires --q<id> when more than one question is open')
    return [
      answeredQuestion(input.open[0]!, answer, input.answer.fromOperator, input.answer.typedValue),
    ]
  }
  const invalid: string[] = []
  const seen = new Set<string>()
  for (const ruling of rulings) {
    if (seen.has(ruling.questionId)) invalid.push(`--q${ruling.questionId} given more than once`)
    seen.add(ruling.questionId)
    if (input.open.some((question) => question.record_id === ruling.questionId)) continue
    invalid.push(await namedQuestionRefusal(ruling.questionId, input.runId))
  }
  if (invalid.length)
    throw new Error(
      `refusing the whole ruling: ${invalid.join('; ')}\n` +
        `nothing was stored\nworking forms:\n${ANSWER_WORKING_FORMS}`,
    )
  return input.open.flatMap((question) => {
    const ruling = rulings.find((item) => item.questionId === question.record_id)
    if (!ruling) return []
    const answer = validatedRuling(ruling.text, ruling.fromOperator, input.argvLimit)
    return [answeredQuestion(question, answer, ruling.fromOperator, ruling.typedValue)]
  })
}

function validatedRuling(
  text: string,
  fromOperator: boolean,
  argvLimit: number | undefined,
): string {
  assertRecordShape(answerRecordShape(fromOperator), text)
  const nul = text.indexOf('\0')
  if (nul >= 0)
    throw new Error(
      `ruling contains a NUL at byte offset ${Buffer.byteLength(text.slice(0, nul), 'utf8')}\nworking forms:\n${ANSWER_WORKING_FORMS}`,
    )
  const bytes = Buffer.byteLength(text, 'utf8')
  if (argvLimit !== undefined && bytes > argvLimit)
    throw new Error(
      `ruling is ${bytes} bytes; this agent's resume transport is bounded at ${argvLimit} bytes\nworking forms:\n${ANSWER_WORKING_FORMS}`,
    )
  return text
}

type AnswerRootRow = {
  number: number
  record_id: string
  agent: string
  job: string
  cwd: string | null
  worktree: string | null
  branch: string | null
  base_commit: string | null
  vendor_session: string | null
  status: string
  session_id: string | null
  turn: number
  parent_run_record_id: string | null
  worktree_source: 'recipe' | 'git' | 'clone' | 'readonly_recipe' | null
  evidence_excluded: string | null
  repo: string | null
  launch_key: string | null
  task_record_id: string | null
}

function answerRoot(requestedId: string): AnswerRootRow | null {
  return db()
    .query(
      `SELECT root.record_id, root.number, root.record_id, root.agent, root.job, root.cwd, root.worktree, root.branch,
          root.base_commit, root.vendor_session, root.status, root.session_id,
          root.turn, root.parent_run_record_id, root.worktree_source, root.evidence_excluded, root.repo,
          root.launch_key, root.task_record_id
     FROM run requested
     JOIN run root ON root.record_id = COALESCE(requested.parent_run_record_id, requested.record_id)
    WHERE requested.record_id = ?`,
    )
    .get(requestedId) as AnswerRootRow | null
}

function requireAnswerAuthority(
  requestedId: string,
  channel: AnswerChannel,
  fromOperator: boolean,
  dashboardAuthorized: boolean,
  authority: RootAuthority,
) {
  const decision = answerAuthorityDecision({
    channel,
    fromOperator,
    sessionIdPresent: process.env.CLAUDE_CODE_SESSION_ID !== undefined,
    depthPresent: process.env.BOTTEGA_DEPTH !== undefined,
    dashboardAuthorized,
    owner: authority.owner,
    actor: authority.actor,
    ownerProcess: authority.ownerProcess,
    ownerLastSeenAt: authority.ownerLastSeenAt,
    chainLastActivityAt: authority.chainLastActivityAt,
    coordinatorRun: authority.coordinatorRun,
    now: authority.now,
    windowMs: authority.windowMs,
  })
  if (decision.kind !== 'refuse') return decision
  if (decision.code === 'operator-attribution') throw new RefusalError(runUiOperatorRefusal())
  if (decision.code === 'dashboard-capability')
    throw new Error('--channel ui requires the dashboard capability')
  if (decision.code === 'session-marker')
    throw new Error(`--channel ui is refused when ${decision.actor} is set`)
  throw new Error(
    decision.actor
      ? `run ${requestedId} is owned by session ${decision.owner}; current session ${decision.actor} cannot answer it (owner active within the window)`
      : `run ${requestedId} is owned by session ${decision.owner}; ${callerIdentityRefusal(callerIdentity(), 'answer')}`,
  )
}

async function readOpenQuestions(id: string, status: string): Promise<OpenQuestion[]> {
  const open = await openChainQuestions<OpenQuestion>(db(), id)
  if (open.length) return open
  const asked = (await questionsForRunChain(db(), id)).length
  throw new Error(
    asked
      ? `run ${id} has already been ruled on; its current status is ${status}`
      : `run ${id} has no questions to answer; its current status is ${status}`,
  )
}

function answerReport(
  result: AnswerWaitingResult,
  answers: AnsweredQuestion[],
  open: OpenQuestion[],
): AnswerRunReport {
  const openById = new Map(open.map((question) => [question.record_id, question]))
  return {
    result,
    answeredQuestions: answers.map((answer) => {
      const question = openById.get(answer.record_id)
      if (!question)
        throw new Error(`answered question ${answer.record_id} was not open on this run`)
      return {
        recordId: answer.record_id,
        number: answer.number,
        fromOperator: answer.fromOperator,
        taskHolder: question.taskHolder,
      }
    }),
  }
}

function requireAnswerableLiveness(
  id: string,
  row: { status: string; evidence_excluded: string | null },
  open: OpenQuestion[],
): void {
  const refusal = answerRunLivenessRefusal(
    { status: row.status, voided: row.evidence_excluded !== null },
    open,
  )
  if (refusal === null) return
  throw new Error(
    `run ${id} is ${refusal}. ` +
      'invariant: a ruling resumes a live chain; a terminal chain is retried or abandoned. ' +
      `${PLATFORM_SLUG} run retry ${id} --agent <name> (carries the recorded ruling) or ${PLATFORM_SLUG} run abandon ${id}`,
  )
}

function reportUnownedAdoption(
  id: string,
  owner: string | null,
  callerSession: string | null,
  ownerAuthorized: boolean,
): void {
  if (owner || !callerSession || !ownerAuthorized) return
  console.error(
    `run ${id} is unowned; session ${callerSession} may rule and will adopt the chain, ` +
      'and that answering identity will be recorded',
  )
}

async function refuseUserRuling(
  project: string | null,
  taskRecordId: string | null,
  fromOperator: boolean,
): Promise<void> {
  if (!project) return
  const rulings = await resolveAnswerRulings(project, { taskRecordId })
  const refusal = answerRulingRefusal(rulings, fromOperator)
  if (refusal) throw new Error(refusal)
}

async function requireRulingAttributions(
  row: Pick<AnswerRootRow, 'repo' | 'task_record_id'>,
  input: AnswerRunInput,
): Promise<boolean> {
  if (!Array.isArray(input.rulings)) {
    await refuseUserRuling(row.repo, row.task_record_id, input.fromOperator)
    return input.fromOperator
  }
  for (const ruling of input.rulings) {
    await refuseUserRuling(row.repo, row.task_record_id, ruling.fromOperator)
  }
  return input.rulings.some((ruling) => ruling.fromOperator)
}

function requireAnswerRun<Row>(row: Row | null, requestedId: string): Row {
  if (!row) throw new Error(`no run ${requestedId}`)
  return row
}

async function latestRetryTurn(
  id: string,
  rootId: string,
  hasRecordedRulings: boolean,
): Promise<{ record_id: string; status: string }> {
  const latest = db()
    .query(
      `SELECT record_id,status FROM run WHERE record_id=? OR parent_run_record_id=? ORDER BY turn DESC,number DESC LIMIT 1`,
    )
    .get(rootId, rootId) as { record_id: string; status: string }
  if (latest.status !== 'asking' || hasRecordedRulings) return latest
  const questions = (await questionsForRunChain(db(), rootId)).filter(
    ({ answered_at, closed_at }) => answered_at === null && closed_at === null,
  ) as { number: number; question: string }[]
  throw new Error(
    `run ${id} is asking with open questions: ${questions.map((q) => `q${q.number}: ${q.question}`).join('; ')}. ` +
      `Answer them, or ${PLATFORM_SLUG} run abandon ${id}`,
  )
}

type RetryRunRow = {
  record_id: string
  root_record_id: string
  agent: string
  job: string
  cwd: string | null
  root_cwd: string | null
  root_base_commit: string | null
  prompt_path: string | null
  probe: number
  status: string
  failure_kind: string | null
  mcp: number | null
  mcp_error: string | null
  schema_path: string | null
  model: string | null
  lens: string | null
  review_role: ReviewRole | null
  review_ref: string | null
  launch_cwd: string | null
  launch_seed: string | null
  launch_key: string | null
  launch_base: string | null
  no_failover: number
  keep_tree: number
  keep_tree_until: string | null
  keep_tree_reason: string | null
  started_at: string
  repo: string | null
  project_record_id: string | null
  branch_kept: string | null
  agent_explicit: number
  branch_kept_tip: string | null
  continued_with_findings: number
}

function retryReviewBindings(row: Pick<RetryRunRow, 'lens' | 'review_role' | 'prompt_path'>) {
  return {
    lens: row.lens ?? undefined,
    reviewRole: row.review_role ?? undefined,
    lensInputs: successorReviewLensInputStatusesFromPrompt(row.prompt_path),
  }
}

function retryAgentBindings(
  row: Pick<RetryRunRow, 'root_record_id' | 'agent' | 'agent_explicit' | 'model'>,
  options: { agent?: string; model?: string },
) {
  const neverStarted = row.agent === '(pending)'
  const agent = options.agent ?? (neverStarted ? undefined : row.agent)
  if (!agent)
    return {
      agent,
      agentExplicit: false,
      model: options.model,
      transport: undefined,
      neverStarted,
    }
  return {
    agent,
    agentExplicit: Boolean(options.agent || row.agent_explicit),
    model: retryModelForAgent(row.agent, row.model, agent, options.model),
    transport: retryTransport(agent !== row.agent, agent, transportTurns(row.root_record_id)),
    neverStarted,
  }
}

function retryTreeForNeverStarted<T>(neverStarted: boolean, cwd: string, resolve: () => T) {
  if (neverStarted) return { cwd, resume: undefined }
  return resolve()
}

function writingRetryWorkspace(
  id: string,
  row: RetryRunRow,
  needed: boolean,
  strandedRecordOnly: boolean,
  cursorWorktree: string | null,
  cursorTreeAttribution: ContinueRunDependencies['cursorTreeAttribution'],
) {
  if (!needed) return null
  return resolveWritingRetryWorkspace({
    id,
    rootId: row.root_record_id,
    job: row.job,
    launchKey: row.launch_key,
    repo: row.repo,
    projectId: row.project_record_id,
    branchKept: row.branch_kept,
    branchKeptTip: row.branch_kept_tip,
    strandedRecordOnly,
    cursorWorktree,
    cursorTreeAttribution,
  })
}

function retryKeepTree(row: RetryRunRow) {
  return recordedKeepTreeExemption(
    {
      keepTree: row.keep_tree,
      keepTreeUntil: row.keep_tree_until,
      keepTreeReason: row.keep_tree_reason,
      startedAt: row.started_at,
    },
    new Date().toISOString(),
  )
}

async function recordedRulingsForRetry(rootId: string): Promise<RecordedRuling[]> {
  const chainQuestions = await questionsForRunChain(db(), rootId)
  const pendingIds = new Set(
    pendingQuestionIds(db(), {
      questionIds: chainQuestions.map(({ record_id }) => String(record_id)),
    }),
  )
  return chainQuestions
    .filter(({ record_id, answer }) => pendingIds.has(String(record_id)) && answer !== null)
    .sort((a, b) => Number(a.number) - Number(b.number)) as RecordedRuling[]
}

async function continueWritingRetry(
  id: string,
  retryAuthority: RootAuthority,
  row: Pick<RetryRunRow, 'continued_with_findings'>,
  options: { flags: RunFlags },
  helpers: RunAnswerHelpers,
): Promise<string> {
  const { flags } = options
  const reportDetached = reportsBeforeFollow(flags)
    ? (childId: string, jobName: string) =>
        reportContinuedRun(childId, jobName, flags, helpers.presentation)
    : undefined
  const resumed = await continueRun(id, undefined, helpers.argvResumeLimit, undefined, {
    ...helpers,
    continuedWithFindings: Boolean(row.continued_with_findings),
    reportDetached,
  })
  const detail = `continued as run ${resumed.childId}`
  auditRunMutation(retryAuthority, 'retry', detail, db(), resumed.childId)
  if (!resumed.reported)
    await reportContinuedRun(resumed.childId, resumed.job, flags, helpers.presentation)
  return resumed.childId
}

export async function retryRun(
  id: string,
  options: { agent?: string; model?: string; flags: RunFlags },
  helpers: RunAnswerHelpers,
): Promise<string> {
  let retryAuthority = authorizeRunMutation(id, 'retry')
  const row = db()
    .query(
      `SELECT requested.record_id, COALESCE(requested.parent_run_record_id,requested.record_id) root_record_id,
          requested.agent, requested.job, requested.cwd, requested.prompt_path,
          requested.probe, requested.status, requested.failure_kind, requested.mcp, requested.mcp_error,
          requested.schema_path, requested.model, requested.lens, requested.review_role, COALESCE(requested.review_ref, root.review_ref) review_ref, COALESCE(requested.launch_cwd, root.launch_cwd) launch_cwd,
          requested.launch_seed, requested.launch_key, COALESCE(requested.launch_base, root.launch_base) launch_base, requested.no_failover, requested.keep_tree, requested.keep_tree_until, requested.keep_tree_reason,
          requested.started_at, requested.continued_with_findings, root.repo, root.project_record_id, root.cwd root_cwd,
          root.base_commit root_base_commit, root.branch_kept, root.branch_kept_tip, root.agent_explicit
     FROM run requested JOIN run root ON root.record_id=COALESCE(requested.parent_run_record_id,requested.record_id)
     WHERE requested.record_id = ?`,
    )
    .get(id) as RetryRunRow | null
  if (!row) throw new Error(`no run ${id}`)
  assertAgentWorkRun(id, row.job, 'retried')
  // Continue a writing retry in its conversation tree instead of cutting one beside the partial edit.
  const recordedRulings = await recordedRulingsForRetry(row.root_record_id)
  const writesRepo = Boolean(job(row.job).needs.writesRepo)
  const readsRepo = Boolean(job(row.job).needs.readsRepo)
  const { agent, neverStarted, agentExplicit, model, transport } = retryAgentBindings(row, options)
  const preliminaryPath = retryConversationPath(
    writesRepo,
    recordedRulings.length > 0,
    agent,
    row.agent,
    neverStarted,
  )
  if (preliminaryPath?.action === 'continue')
    return continueWritingRetry(id, retryAuthority, row, options, helpers)
  if (!row.prompt_path || !existsSync(row.prompt_path)) {
    throw new Error(
      `run ${id} has no prompt on disk — it predates prompt capture, or the file has aged out ` +
        `after ${KEEP_RUN_FILES_DAYS} days. Nothing to re-send.`,
    )
  }
  const latestTurn = await latestRetryTurn(id, row.root_record_id, recordedRulings.length > 0)
  const latestCheckout = db()
    .query(
      `SELECT cwd,worktree,base_commit FROM run
       WHERE record_id=? OR parent_run_record_id=? ORDER BY turn DESC,number DESC LIMIT 1`,
    )
    .get(row.root_record_id, row.root_record_id) as {
    cwd: string | null
    worktree: string | null
    base_commit: string | null
  }
  const checkout = continuationCheckoutForRetry(neverStarted, {
    rootId: row.root_record_id,
    requiresRepo: readsRepo,
    latestCwd: latestCheckout.cwd,
    rootCwd: row.root_cwd,
    rootRepo: row.repo,
  })
  const instructions = continuationInstructionsForFreshRetry(writesRepo, id, row.root_record_id)
  const workspace = writingRetryWorkspace(
    id,
    row,
    preliminaryPath.action === 'needs-writing-workspace',
    recordedRulings.length > 0 && latestTurn.status === 'asking',
    helpers.cursorWorktree ?? null,
    helpers.cursorTreeAttribution,
  )
  console.error(
    `— retrying run ${id} (${row.agent}/${row.job}` +
      (row.failure_kind ? `, ${row.failure_kind}` : '') +
      `)${retryTarget(agent)}`,
  )
  retryAuthority = writeTransaction(() => {
    retryAuthority = reauthorizeRunMutation(retryAuthority, 'retry')
    return adoptRunMutation(retryAuthority, 'retry')
  })
  const retryTree = retryTreeForNeverStarted(neverStarted, row.cwd ?? process.cwd(), () =>
    resolveRetryTree({
      rootId: row.root_record_id,
      projectName: row.repo,
      projectPath: checkout!.project?.path ?? null,
      readsRepo,
      writesRepo,
      reviewRef: row.review_ref,
      checkoutCwd: checkout!.cwd,
      baseCommit: row.review_ref ? null : (latestCheckout.base_commit ?? row.root_base_commit),
      agent: agent!,
      sessionId: retryAuthority.owner,
    }),
  )
  // Dispatch detached; reporting below decides whether the command follows the coordinator.
  const originalPrompt = readFileSync(row.prompt_path, 'utf8')
  const renderedRulings = recordedRulings.length ? rulingPrompt(recordedRulings) : null
  const retryPrompt = workspace
    ? renderWritingRetryPrompt({
        originalSpec: originalPrompt,
        continuationInstructions: instructions,
        rulings: renderedRulings,
        commit: workspace.commit,
        taskPointer: previousAttemptTaskPointer({
          checkpoint: latestCheckpoint(db(), row.root_record_id)?.task_pointer ?? null,
          latestScratch: readTaskPointer(runScratchDir(latestTurn.record_id)),
          rootScratch: readTaskPointer(runScratchDir(row.root_record_id)),
        }),
      })
    : renderedRulings
      ? `${originalPrompt}\n\n---\n\n${renderedRulings}`
      : originalPrompt
  const dispatchState = readDispatchState(row.root_record_id)
  const launch = resolveRetryLaunch({
    rootId: row.root_record_id,
    writesRepo,
    inheritedCwd: workspace?.cwd ?? retryTree.cwd,
    originalLaunchCwd: row.launch_cwd,
    launchBase: row.launch_base,
  })
  let newId: string
  try {
    newId = await (helpers.dispatch ?? detach)(
      row.job,
      retryPrompt,
      {
        agent,
        agentExplicit,
        schema: row.schema_path ?? undefined,
        mcp: mcpRequestFromStored(row.mcp, row.mcp_error),
        model,
        ...retryReviewBindings(row),
        review: row.review_ref ?? undefined,
        probe: !!row.probe,
        retryOf: id,
        cwd: launch.cwd,
        repo: row.repo ?? undefined,
        seed: row.launch_seed ?? undefined,
        key: row.launch_key ?? undefined,
        base: launch.base,
        launchBase: launch.launchBase,
        noFailover: !!row.no_failover,
        transport,
        keepTree: retryKeepTree(row),
        deliverables: dispatchState.deliverables,
        timeoutMinutes: dispatchState.timeoutMinutes ?? undefined,
        resume: workspace
          ? writingRetryResumeOptions({
              workspace,
              rootId: row.root_record_id,
              agent: agent!,
              retireAsking: recordedRulings.length > 0 && latestTurn.status === 'asking',
              sessionId: retryAuthority.owner,
            })
          : retryTree.resume,
      },
      agent,
    )
  } catch (error) {
    appendQuestionDeliveries(
      recordedRulings.map((ruling) => ruling.record_id),
      {
        runId: null,
        mode: QUESTION_DELIVERY_MODE_RETRY,
        outcome: QUESTION_DELIVERY_OUTCOME_FAILED,
        at: new Date(Date.now()).toISOString(),
        error: (error as Error).message,
      },
    )
    throw error
  }
  if (recordedRulings.length) {
    appendQuestionDeliveries(
      recordedRulings.map((ruling) => ruling.record_id),
      {
        runId: newId,
        mode: QUESTION_DELIVERY_MODE_RETRY,
        outcome: QUESTION_DELIVERY_OUTCOME_DELIVERED,
        at: new Date(Date.now()).toISOString(),
      },
    )
  }
  auditRunMutation(retryAuthority, 'retry', `retried as run ${newId}`, db(), newId)
  console.error(`— run ${newId} is retry of ${id}`)
  return reportContinuedRun(newId, row.job, options.flags, helpers.presentation).then(() => newId)
}
/**
 * Rule on what a worker asked, and set it going again.
 *
 * The ruling RESUMES the worker's own session rather than starting a new run,
 * keeping everything it read in context. A design question costs one short
 * turn instead of a fresh survey, so asking stays cheaper than guessing.
 */
export async function answerRun(
  requestedId: string,
  input: AnswerRunInput,
  helpers: RunAnswerHelpers,
): Promise<AnswerRunReport> {
  const row = requireAnswerRun(answerRoot(requestedId), requestedId)
  const hasOperatorRuling = await requireRulingAttributions(row, input)
  const id = row.record_id
  refuseEscapedChain(id)
  writableDb()
  let answerAuthority = runMutationActor(requestedId)
  const authorityDecision = requireAnswerAuthority(
    requestedId,
    input.channel,
    hasOperatorRuling,
    (helpers.dashboardAuthorized ?? dashboardCapabilityAuthorized)(),
    answerAuthority,
  )
  if (authorityDecision.kind === 'allow-as-operator')
    answerAuthority = { ...answerAuthority, actor: authorityDecision.actor }
  /**
   * Questions are collected ACROSS THE WHOLE CHAIN, not just off the root.
   *
   * A worker that blocks on turn two records its questions against the CHILD
   * row while the roll-up marks the ROOT blocked. Looking only at the root
   * found nothing to answer and looking at the child was refused as
   * non-root — so a conversation that asked twice could not be continued at
   * all. Found in review, and it is the shape every multi-turn escalation
   * takes after the first.
   */
  const open = await readOpenQuestions(id, row.status)

  // A ruling resumes a live chain. Stopped, failed, stale and voided roots
  // used to record the answer and spawn a new turn, which is retry's job.
  requireAnswerableLiveness(id, row, open)

  // A last-seen timeout used to make a question appear adoptable, and this
  // command then accepted the adoption. Only the architect session that
  // dispatched the conversation has standing to change its specification.
  const callerSession = answerAuthority.actor
  reportUnownedAdoption(
    id,
    row.session_id,
    callerSession,
    authorityDecision.kind === 'allow-as-owner',
  )

  /**
   * TWO WAYS A QUESTION ARRIVES, and they are answered differently.
   *
   * `blocked` means the worker ended its turn and is waiting to be resumed —
   * the ruling has to start it again. `running` means the worker is ALIVE and
   * sitting inside an `ask_orchestrator` tool call, so writing the answer is
   * the entire delivery: it is polling for exactly that row, and resuming a
   * process that never stopped would start a second worker on the same
   * worktree.
   *
   * This is the defect the live channel shipped with. Questions asked through
   * MCP land against a `running` run, and this command accepted nothing but
   * `blocked` — so the tool could never be answered and every live question
   * ran to its timeout. The headline feature did not work end to end, and the
   * test that "proved" it wrote the answer with raw SQL, bypassing the very
   * guard that was refusing it.
   */
  const live = open.filter((q) => runQuestionOwnerLive(q.owner_status) && pidAlive(q.owner_pid))
  const stopped = open.filter((q) => !live.includes(q))
  if (live.length && stopped.length) {
    throw new Error(mixedQuestionOwnerRefusal(id, live, stopped))
  }
  const ownersLive = live.length > 0
  const skipResume = input.recordOnly && !ownersLive
  if (
    !ownersLive &&
    // Answer asks: is every open question's owner waiting for a ruling?
    !stopped.every((q) => runQuestionOwnerLive(q.owner_status))
  )
    throw new Error(questionsNotWaitingRefusal(id, stopped))

  const latest = db()
    .query(
      `SELECT record_id, agent, vendor_session, turn, cwd, worktree, branch, base_commit, worktree_source, executor
     FROM run WHERE record_id = ? OR parent_run_record_id = ?
    ORDER BY turn DESC LIMIT 1`,
    )
    .get(id, id) as {
    record_id: string
    agent: string
    vendor_session: string | null
    turn: number
    cwd: string | null
    worktree: string | null
    branch: string | null
    base_commit: string | null
    worktree_source: 'recipe' | 'git' | 'clone' | 'readonly_recipe' | null
    executor: 'external' | 'harness'
  }
  const sessionFrom = latest.vendor_session
    ? latest
    : (db()
        .query(
          `SELECT record_id, agent, vendor_session, turn
         FROM run WHERE (record_id = ? OR parent_run_record_id = ?) AND vendor_session IS NOT NULL
        ORDER BY turn DESC LIMIT 1`,
        )
        .get(id, id) as {
        record_id: string
        agent: string
        vendor_session: string
        turn: number
      } | null)
  const resumeAgent = sessionFrom?.agent ?? latest.agent

  // The CLI adapter resolves positional, file, and stdin sources before the
  // service boundary. Other adapters supply validated ruling text directly.
  const argvLimit = ownersLive ? undefined : helpers.argvResumeLimit(resumeAgent)
  const answers = await collectAnswers({ runId: id, open, answer: input, argvLimit })
  await assertAnswersReady(open.length, answers, input, ownersLive)
  if (
    answerResumeUnavailable({
      ownersLive,
      skipResume,
      executor: latest.executor,
      vendorSession: sessionFrom?.vendor_session,
      resumable: AGENTS[resumeAgent]?.caps.resumable,
    })
  ) {
    throw new Error(
      `run ${id} cannot be resumed: no vendor session (agent ${resumeAgent}); ` +
        `the ruling was NOT recorded; options: \`${PLATFORM_SLUG} run retry ${id} --agent …\` to ` +
        `re-dispatch with the ruling appended to the spec, or \`${PLATFORM_SLUG} run abandon ${id}\``,
    )
  }
  if (!ownersLive) {
    const assembledLimit = helpers.argvResumeLimit(resumeAgent)
    if (assembledLimit !== undefined) {
      const turnPrompt = rulingPrompt(answers)
      const packed = await packedResumePromptWithCarriedAttachments(row.job, turnPrompt, id)
      const assembled = Buffer.byteLength(packed, 'utf8')
      if (assembled > assembledLimit) {
        const shrink = [...answers]
          .map((a) => ({ number: a.number, bytes: Buffer.byteLength(a.answer, 'utf8') }))
          .sort((a, b) => b.bytes - a.bytes || a.number - b.number)
          .map((a) => `--q${a.number} (${a.bytes} bytes)`)
          .join(', ')
        throw new Error(
          `assembled resume prompt is ${assembled} bytes; this agent's resume transport is bounded at ${assembledLimit} bytes\n` +
            `rulings that would need to shrink: ${shrink}\n` +
            `nothing was stored\nworking forms:\n${ANSWER_WORKING_FORMS}`,
        )
      }
    }
  }

  const checkout = continuationCheckoutForAnswer({
    rootId: id,
    skipResume,
    ownersLive,
    requiresRepo: Boolean(job(row.job).needs.readsRepo),
    latestCwd: latest.cwd,
    rootCwd: row.cwd,
    rootRepo: row.repo,
  })
  const now = new Date(Date.now()).toISOString()
  const attributions = answerAttributions(
    authorityDecision.kind,
    input.channel,
    answers,
    callerSession,
  )
  writeTransaction(() => {
    if (authorityDecision.kind === 'allow-as-owner') {
      answerAuthority = reauthorizeRunMutation(answerAuthority, 'answer')
      answerAuthority = adoptRunMutation(answerAuthority, 'answer')
    }
  })
  await applyArchitectQuestionAnswers({
    database: db(),
    answers,
    attributions,
    answeredAt: now,
    channel: input.channel,
    ownersLive,
    skipResume,
    open,
    refusal: (questionId) => `--q${questionId} is no longer open on this chain`,
  })
  await finishAnswerMutation(skipResume, ownersLive, answerAuthority, id, helpers, row)

  if (skipResume) {
    if (!input.json)
      console.log(
        `recorded ${answers.length} ruling(s) for run ${id}; resume was skipped by --record-only. ` +
          `The run remains asking; use ${PLATFORM_SLUG} run retry ${id} --agent … to re-dispatch with the ruling appended to the spec, ` +
          `or ${PLATFORM_SLUG} run abandon ${id}.`,
      )
    return answerReport(answerResult('recorded', id, row.number, null), answers, open)
  }

  if (ownersLive) {
    // Delivered. The worker's own tool call is polling this row and will
    // return with it inside a second; there is nothing else to do, and
    // starting a new turn here would put two workers in one worktree.
    if (!input.json)
      console.log(
        `ruled on ${answers.length} question(s) — the owning turn is still working and will ` +
          `pick this up from its ask_orchestrator call.`,
      )
    return answerReport(answerResult('delivered-live', id, row.number, null), answers, open)
  }

  const worktreePath = latest.worktree ?? row.worktree
  /**
   * DETACHED, for the reason `bottega run start` already is.
   *
   * A resumed turn is a full agent run — minutes, not seconds — and run in
   * the foreground it outlives an agent harness's command timeout, which
   * kills the whole process group and takes the worker down with it. That is
   * not hypothetical: it happened on the first multi-turn ruling of real
   * work, and the worker had finished and written its reply when the group
   * was killed. This command was the last place still doing what the canon's
   * own section says loses the work.
   */
  let childId: string
  const resumeWorker = answerResumeWorker(
    latest.executor,
    resumeAgent,
    sessionFrom?.vendor_session ?? '',
  )
  try {
    childId = await (helpers.dispatch ?? detach)(row.job, rulingPrompt(answers), {
      cwd: checkout!.cwd,
      repo: row.repo ?? undefined,
      ...resumeLaunchForRoot(id),
      transport: chainTransport(id) ?? undefined,
      resume: {
        kind: 'continue',
        parent: id,
        agent: resumeWorker.agent,
        session: resumeWorker.session,
        turn: latest.turn + 1,
        sessionId: row.session_id,
        worktree: worktreePath
          ? {
              path: worktreePath,
              branch: latest.branch ?? row.branch ?? '',
              base: latest.base_commit ?? row.base_commit ?? '',
              repoRoot:
                (await import('../git/git-environment.ts')).repoRootOf(worktreePath) ??
                checkout!.project?.path ??
                checkout!.cwd,
              source: latest.worktree_source ?? row.worktree_source ?? undefined,
            }
          : null,
      },
    })
  } catch (e) {
    const error = (e as Error).message
    await restoreOpenQuestionsAfterResumeFailure(open, answerAuthority.actor, error)
    throw new Error(
      `Resume failed: ${error}\nThe ruling was rolled back and the question is still open.`,
    )
  }
  appendQuestionDeliveries(
    open.map((question) => question.record_id),
    {
      runId: childId,
      mode: QUESTION_DELIVERY_MODE_RESUME,
      outcome: QUESTION_DELIVERY_OUTCOME_DELIVERED,
      at: new Date(Date.now()).toISOString(),
    },
  )
  auditRunMutation(answerAuthority, 'answer', null, db(), childId)
  const result = await reportAnswerResume({
    rootId: id,
    rootNumber: row.number,
    childId,
    job: row.job,
    answerCount: answers.length,
    json: input.json,
    flags: input.flags,
    presentation: helpers.presentation,
  })
  return answerReport(result, answers, open)
}
