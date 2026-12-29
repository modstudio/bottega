// concern: run-listing
/** Knows run list and state rendering. Must not know run control, transports, routing, the CLI, or worktrees. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { RunIdentity } from '../../../shared/orch-contract.ts'
import {
  type FailoverSuccessor,
  failoverSuccessors,
  mayStillFailOver,
  resolveFailover,
} from '../collect/collect.ts'
import { db } from '../database/db.ts'
import {
  idleLabel,
  idleMsSince,
  liveOperationalStatusFromEvents,
  readEventLog,
  runEventsPath,
} from '../events.ts'
import { UNSCORED_WHERE } from '../evidence/pending-score-sql.ts'
import { failureReason, type OutcomeRow, outcomeOf } from '../outcome.ts'
import type { ProcessSample } from '../process-resource-sampler.ts'
import { questionRulings } from '../question-store/question-store-read.ts'
import { localRowCommandSpace, localRowSpaceFilter } from '../record/local-row-command-space.ts'
import { publishChangeCursor } from './collect-change.ts'
import { liveMemberStall } from './live-run-member.ts'
import { questionsForRunChains } from './question-open.ts'
import type {
  AnswerChannel,
  AnswererKind,
  AskedVia,
  QuestionDeliveryMode,
  QuestionDeliveryOutcome,
} from './question-vocabulary.ts'
import { currentRunMemberJoin } from './run-chain.ts'
import { checkRunCommandSpace } from './run-command-space.ts'
import { classifyRunIdentifier, resolveRunIdentifierOrNull } from './run-identifier.ts'
import { parseRunListSince } from './run-listing-since.ts'
import {
  isFreshRunHostWait,
  isRunQueuedForCapacity,
  RUN_HOST_WAIT_MAX_MS,
} from './run-liveness-policy.ts'
import { LIVE_RUN_STATUS_SQL, RUN_LIVE_STATUSES } from './run-status.ts'
import { type SubscriptionCostContext, withReportedCost } from './run-subscription-cost.ts'
import { subscriptionCostFacts } from './run-subscription-cost-store.ts'
import { agentWorkValue } from './synthetic-lifecycle-job.ts'

const FAILURE_KINDS_WITH_LISTED_ERROR = new Set(['contract', 'unevidenced', 'premature-final'])

export function runIdentityMap(): RunIdentity[] {
  return db().query<RunIdentity, []>('SELECT number, record_id FROM run ORDER BY number').all()
}

function questionDeliveries(questionRecordId: string, questionId: number) {
  return (
    db()
      .query(
        `SELECT delivery.id,delivery.question_record_id,
              delivery_run.number AS run_number, delivery.run_record_id,
              delivery.mode, delivery.outcome, delivery.at, delivery.error
         FROM question_delivery delivery
         LEFT JOIN run delivery_run ON delivery_run.record_id=delivery.run_record_id
        WHERE delivery.question_record_id=? ORDER BY delivery.id`,
      )
      .all(questionRecordId) as {
      id: number
      question_record_id: string
      run_number: number | null
      run_record_id: string | null
      mode: QuestionDeliveryMode
      outcome: QuestionDeliveryOutcome
      at: string
      error: string | null
    }[]
  ).map((delivery) => ({ ...delivery, question_id: questionId }))
}

type RunListingFlags = {
  has(name: string): boolean
  flag(name: string): string | undefined
  values(name: string): string[]
}
type RunListingWarningRow = {
  job: string
  branch: string | null
  minted_branch: string | null
  status: string
  latency_ms: number | null
  probe: number
  output_path: string | null
  writesRepo: boolean
}

type RunListingPresentation = {
  log(...values: unknown[]): void
  dur(ms: number | null | undefined): string
  chainIsStranded(rootId: string): boolean
  strandedRecovery(rootId: string): string
  thinOutputWarning(row: RunListingWarningRow): string | null
  processObservation: {
    sampleProcesses(): ProcessSample[]
    processStartTime(pid: number): string | null
  }
  clock(): number
  subscriptionCost?: SubscriptionCostContext
}

function listedRunWithCost(
  listed: Record<string, unknown>,
  turns: unknown,
  subscriptionCost: SubscriptionCostContext,
) {
  const pricedTurns = Array.isArray(turns)
    ? turns.map((turn) => withReportedCost(turn as Record<string, unknown>, subscriptionCost))
    : turns
  const row = pricedTurns ? { ...listed, turns: pricedTurns } : listed
  return withReportedCost(row, subscriptionCost)
}

function listingHumanCurrent(finalRecordId: string, json: boolean) {
  if (json) return {}
  return db()
    .query(
      `SELECT status, latency_ms, vendor_tokens, route_reason, probe, output_path, branch, minted_branch
         FROM run WHERE record_id=?`,
    )
    .get(finalRecordId) as {
    status: string
    latency_ms: number | null
    vendor_tokens: number | null
    route_reason: string | null
    probe: number
    output_path: string | null
    branch: string | null
    minted_branch: string | null
  }
}

function listingTurns(recordId: string, json: boolean) {
  if (!json) return undefined
  return db()
    .query(
      `SELECT record_id, number, started_at, agent, executor, latency_ms, vendor_tokens, model_calls, peak_call_tokens, quota_used_percent_start, quota_used_percent_end, quota_window_minutes, quota_resets_at, vendor_cost_usd, vendor_estimated_cost_usd, vendor_cost_source, status, turn, input_tree, sandbox, resource_cpu_ms, resource_peak_rss_bytes, resource_samples, resource_source
         FROM run WHERE record_id = ? OR parent_run_record_id = ?
        ORDER BY turn, number`,
    )
    .all(recordId, recordId)
}

function reportRouteAndExecutor(row: Record<string, unknown>, log: (...values: unknown[]) => void) {
  if (row.route_reason) log(`      route: ${String(row.route_reason)}`)
  if (row.executor === 'harness') log('      executor: harness')
}

export function listingQuestion(q: Record<string, unknown>) {
  const question = q as {
    number: number
    record_id: string
    space_id?: string | null
    run_record_id: string
    run_number: number
    asked_at: string
    answered_at: string | null
    asked_via: AskedVia | null
    answerer_kind: AnswererKind | null
    answer_channel: AnswerChannel | null
    answer_override_code?: string | null
    overturned_at: string | null
    closed_at: string | null
    close_reason: string | null
  }
  return {
    id: question.number,
    record_id: question.record_id,
    space_id: question.space_id ?? null,
    run_record_id: question.run_record_id,
    run_number: question.run_number,
    asked_at: question.asked_at,
    answered_at: question.answered_at ?? null,
    asked_via: question.asked_via ?? null,
    answerer_kind: question.answerer_kind ?? null,
    answer_channel: question.answer_channel ?? null,
    answer_override_code: question.answer_override_code ?? null,
    overturned_at: question.overturned_at ?? null,
    closed_at: question.closed_at ?? null,
    close_reason: question.close_reason ?? null,
    deliveries: questionDeliveries(question.record_id, question.number),
  }
}

function listingQuestions(questions: Record<string, unknown>[] | undefined, json: boolean) {
  if (!json) return undefined
  return (questions ?? []).map(listingQuestion)
}

async function listingQuestionsByRoot(
  rows: Record<string, unknown>[],
  json: boolean,
): Promise<Map<string, Record<string, unknown>[]>> {
  if (!json) return new Map()
  return questionsForRunChains(
    db(),
    rows.map((row) => String(row.record_id)),
  )
}

function listingCostContext(
  json: boolean,
  subscriptionCost: SubscriptionCostContext | undefined,
): SubscriptionCostContext | undefined {
  if (!json) return undefined
  return subscriptionCost ?? { facts: subscriptionCostFacts(), prices: {} }
}

async function listingConversation(
  r: Record<string, unknown>,
  json: boolean,
  subscriptionCost: SubscriptionCostContext | undefined,
  chainIsStranded: (id: string) => boolean,
  strandedRecovery: (id: string) => string,
  questions: Record<string, unknown>[] | undefined,
): Promise<Record<string, unknown>[]> {
  const chain = resolveFailover(db(), r.record_id as string)
  const final = chain.attempts.at(-1)!
  const recordId = String(r.record_id)
  const listedQuestions = listingQuestions(questions, json)
  const listed = {
    ...r,
    ...listingHumanCurrent(final.record_id, json),
    ...(listedQuestions ? { questions: listedQuestions } : {}),
    answer_agent: final.agent,
    failover_chain: chain.attempts.map((attempt) => attempt.agent),
    ...(chainIsStranded(recordId)
      ? {
          status: 'stranded',
          stranded: true,
          recovery_hint: strandedRecovery(recordId),
        }
      : {}),
  }
  if (!subscriptionCost) return [listed]
  return [listedRunWithCost(listed, listingTurns(recordId, json), subscriptionCost)]
}

async function listingConversations(
  rows: Record<string, unknown>[],
  input: {
    json: boolean
    costContext: SubscriptionCostContext | undefined
    chainIsStranded: (id: string) => boolean
    strandedRecovery: (id: string) => string
  },
): Promise<Record<string, unknown>[]> {
  const rooted = rows.map(withRetryRecordId)
  const questionsByRoot = await listingQuestionsByRoot(rooted, input.json)
  return (
    await Promise.all(
      rooted.map((row) =>
        listingConversation(
          row,
          input.json,
          input.costContext,
          input.chainIsStranded,
          input.strandedRecovery,
          questionsByRoot.get(String(row.record_id)),
        ),
      ),
    )
  ).flat()
}

function processSamplesForRows(
  rows: Record<string, unknown>[],
  sampleProcesses: () => ProcessSample[],
): ProcessSample[] {
  return rows.some((row) => row.status === 'running') ? sampleProcesses() : []
}

function freshListedRunHostWait(row: Record<string, unknown>, now: number): boolean {
  return isFreshRunHostWait(String(row.status), (row.host_wait_since as string | null) ?? null, now)
}

/** The member's own terminal instant, the point a successor's wait starts from. */
function terminalInstantMs(row: Record<string, unknown>): number | null {
  const startedAt = (row.current_started_at ?? row.started_at) as string | null
  const latency = (row.current_latency_ms ?? row.latency_ms) as number | null
  if (!startedAt || typeof latency !== 'number') return null
  const started = Date.parse(startedAt)
  return Number.isFinite(started) ? started + latency : null
}

/**
 * Until when this failed run's automatic failover successor is worth waiting
 * for, or null when none can still start.
 *
 * A caller that already reported the failure has no other way to learn that a
 * successor started afterwards, since the successor is a separate root that a
 * read of this one does not return. The closing run picks that successor's
 * agent, and its selection can wait for host capacity first — bounded by
 * RUN_HOST_WAIT_MAX_MS — so the wait this publishes is the run's own terminal
 * instant plus that bound. It is published whether or not it has already
 * passed: the reader holds the clock, and a cutoff is a fact about the run.
 */
function automaticFailoverWatchUntil(
  row: Record<string, unknown>,
  successor: FailoverSuccessor | null,
): string | null {
  if (successor) return null
  const failed = {
    // The member's own status, not the listing's status column: a FAILS_OVER
    // failure whose chain holds an answered ruling still pending delivery is
    // presented as `stranded`, and that label is exactly the state whose late
    // successor this window covers — the successor is what claims the delivery.
    status: String(row.live_member_status ?? row.status),
    failure_kind: (row.failure_kind as string | null) ?? null,
    error: (row.error as string | null) ?? null,
  }
  if (!mayStillFailOver(failed)) return null
  const ended = terminalInstantMs(row)
  return ended === null ? null : new Date(ended + RUN_HOST_WAIT_MAX_MS).toISOString()
}

/**
 * Publish each listed run's automatic failover successor, and the instant its
 * wait for one ends.
 *
 * Every listed row can be a failure awaiting a successor, so one read answers
 * for all of them rather than one query per row. The member timing column the
 * wait is anchored on is internal to the listing and does not reach the row.
 */
function withFailoverWatch(rows: Record<string, unknown>[]): Record<string, unknown>[] {
  const successorByRecord = failoverSuccessors(
    db(),
    rows.map((row) => String(row.latest_member_record_id)),
  )
  return rows.map((row) => {
    const {
      current_latency_ms: _currentLatencyMs,
      latest_member_record_id: _latestMemberRecordId,
      ...published
    } = row
    const successor = successorByRecord.get(String(row.latest_member_record_id)) ?? null
    return {
      ...published,
      automatic_failover_successor:
        successor === null ? null : { number: successor.number, agent: successor.agent },
      automatic_failover_watch_until: automaticFailoverWatchUntil(row, successor),
    }
  })
}

function withRetryRecordId(row: Record<string, unknown>): Record<string, unknown> {
  row.retry_record_id = row.retry_of_record_id ?? null
  delete row.retry_of_record_id
  return row
}

function runListingWarningRow(row: Record<string, unknown>): RunListingWarningRow {
  return {
    job: String(row.job),
    status: String(row.status),
    latency_ms: row.latency_ms as number | null,
    probe: Number(row.probe),
    output_path: row.output_path as string | null,
    writesRepo: false,
    branch: row.branch as string | null,
    minted_branch: row.minted_branch as string | null,
  }
}

function lifecyclePresentation(
  row: Record<string, unknown>,
  outcome: ReturnType<typeof outcomeOf>,
): { status: string; detail: string | null } {
  if (row.stranded === true) return { status: 'stranded', detail: String(row.recovery_hint) }
  const status = outcome.line.split(' - ', 1)[0]!
  const hostWaitSince = row.host_wait_since as string | null
  if (row.waiting_for_capacity === true)
    return { status: 'waiting', detail: row.live_status_detail as string }
  if (row.throttled) return { status: 'throttled', detail: row.live_status_detail as string }
  if (isFreshRunHostWait(String(row.status), hostWaitSince))
    return { status: 'waiting', detail: `waiting for host capacity since ${hostWaitSince}` }
  return {
    status,
    detail: row.status === 'asking' ? outcome.line.slice(status.length + 3) : null,
  }
}

function liveOperationalStatus(liveMemberId: string, live: boolean) {
  const eventLog = live ? readEventLog(runEventsPath(liveMemberId)) : []
  return liveOperationalStatusFromEvents(eventLog)
}

function listedLiveState(
  row: Record<string, unknown>,
  processSamples: ProcessSample[],
  observedAt: number,
  includeLiveStatuses: boolean,
  processStartTime: (pid: number) => string | null,
  parseIdleReclaimedMs: (error: string) => number | null,
): Record<string, unknown> {
  const live = row.status === 'running'
  const lastEventAt = (row.last_event_at as string | null) ?? null
  const startedAt = String(row.current_started_at ?? row.started_at)
  const operational = liveOperationalStatus(String(row.live_member_record_id), live)
  const capacityWaitSince = operational.capacity_wait_since
  const queuedForCapacity = isRunQueuedForCapacity(
    String(row.status),
    (row.host_wait_since as string | null) ?? null,
    capacityWaitSince,
    (row.current_agent_pid as number | null) ?? null,
    observedAt,
  )
  const stallObservation = live
    ? liveMemberStall(
        {
          record_id: String(row.live_member_record_id),
          number: Number(row.live_member_number),
          agent: String(row.current_agent),
          job: String(row.current_job),
          started_at: startedAt,
          last_event_at: lastEventAt,
          session_id: (row.session_id as string | null) ?? null,
          agent_pid: (row.current_agent_pid as number | null) ?? null,
          agent_start_time: (row.current_agent_start_time as string | null) ?? null,
          host_wait_since: (row.host_wait_since as string | null) ?? null,
          capacity_wait_since: capacityWaitSince,
        },
        processSamples,
        observedAt,
        undefined,
        processStartTime,
      )
    : null
  const {
    current_started_at: _currentStartedAt,
    current_agent: _currentAgent,
    current_job: _currentJob,
    current_agent_pid: _currentAgentPid,
    current_agent_start_time: _currentAgentStartTime,
    ...rest
  } = row
  return {
    ...rest,
    ...(includeLiveStatuses ? { live_statuses: RUN_LIVE_STATUSES } : {}),
    idle:
      live && !queuedForCapacity
        ? idleLabel(lastEventAt, startedAt, observedAt)
        : row.failure_kind === 'idle'
          ? 'idle-killed'
          : null,
    idle_ms: live && !queuedForCapacity ? idleMsSince(lastEventAt, startedAt, observedAt) : null,
    waiting_for_host_capacity: freshListedRunHostWait(row, observedAt),
    ...operational,
    stall_state: stallObservation?.state ?? null,
    stall: stallObservation?.detail ?? null,
    reclaimed_ms:
      row.failure_kind === 'idle' ? parseIdleReclaimedMs(String(row.error ?? '')) : null,
  }
}

function addExactFilter(
  where: string[],
  args: Array<string | number>,
  clause: 'r.job = ?' | 'r.agent = ?',
  value: string | undefined,
): void {
  if (!value) return
  where.push(clause)
  args.push(value)
}

function resolveRequestedRunIds(values: string[]): { ids: string[]; unknown: string[] } {
  const ids = new Set<string>()
  const unknown: string[] = []
  for (const value of values) {
    const parsed = classifyRunIdentifier(value)
    if (!parsed) throw new Error(`invalid run id: ${value}`)
    const id = resolveRunIdentifierOrNull(db(), value)
    if (id !== null) ids.add(id)
    else unknown.push(parsed.kind === 'record-id' ? parsed.recordId : value)
  }
  return { ids: [...ids], unknown }
}

function applyRequestedRunFilter(
  requested: { ids: string[]; unknown: string[] },
  sinceFlag: string | undefined,
  where: string[],
  args: (string | number)[],
): void {
  if ((requested.ids.length || requested.unknown.length) && sinceFlag) {
    throw new Error(`${PLATFORM_SLUG} run list --id and --since cannot be combined`)
  }
  // Every requested id was unknown, so no run in the store is this listing's to
  // return: matching nothing is the honest answer, and it keeps the read from
  // becoming a scan of the whole run table.
  if (!requested.ids.length) {
    if (requested.unknown.length) where.push('0')
    return
  }
  const marks = requested.ids.map(() => '?').join(',')
  where.push(`(r.record_id IN (${marks}) OR EXISTS (
    SELECT 1 FROM run requested_turn
     WHERE requested_turn.parent_run_record_id = r.record_id
       AND requested_turn.record_id IN (${marks})
  ))`)
  args.push(...requested.ids, ...requested.ids)
}

function rootIdsForQuestionRows(rows: Record<string, unknown>[]): string[] {
  const suppliedRoots = rows.flatMap((row) =>
    typeof row.root_id === 'string' ? [row.root_id] : [],
  )
  const runIds = [
    ...new Set(
      rows.flatMap((row) => (typeof row.run_record_id === 'string' ? [row.run_record_id] : [])),
    ),
  ]
  if (!runIds.length) return [...new Set(suppliedRoots)]
  return [
    ...new Set(
      suppliedRoots.concat(
        db()
          .query<{ root_id: string }, string[]>(
            `SELECT COALESCE(parent_run_record_id,record_id) root_id FROM run
             WHERE record_id IN (${runIds.map(() => '?').join(',')})`,
          )
          .all(...runIds)
          .map(({ root_id }) => root_id),
      ),
    ),
  ]
}

type RunChangeCursor = { run: number; questions: string | null }
function decodeRunChangeCursor(value: string): RunChangeCursor {
  if (/^\d+$/.test(value)) return { run: Number(value), questions: null }
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString()) as RunChangeCursor
    if (!Number.isSafeInteger(parsed.run) || parsed.run < 0 || !parsed.questions) throw null
    return parsed
  } catch {
    throw new Error('--changed-after cursor is malformed; retry without it for a fresh cursor')
  }
}
const encodeRunChangeCursor = (cursor: RunChangeCursor) =>
  Buffer.from(JSON.stringify(cursor)).toString('base64url')

async function applySinceListingFilter(
  since: string | undefined,
  where: string[],
  args: Array<string | number>,
  spaceId?: string,
): Promise<void> {
  if (!since) return
  const questionRootIds = rootIdsForQuestionRows(
    (await questionRulings(db(), { kind: 'run', since, spaceId })).items,
  )
  where.push(`(
    EXISTS (
      SELECT 1 FROM run turn
       WHERE (turn.record_id = r.record_id OR turn.parent_run_record_id = r.record_id)
         AND turn.started_at >= ?
    )${questionRootIds.length ? ` OR r.record_id IN (${questionRootIds.map(() => '?').join(',')})` : ''}
  )`)
  args.push(since, ...questionRootIds)
}

async function applyChangedAfterFilter(
  after: string | null,
  where: string[],
  args: Array<string | number>,
  spaceId?: string,
): Promise<string | null> {
  if (after === null) return null
  const position = decodeRunChangeCursor(after)
  const changedQuestions = position.questions
    ? await questionRulings(db(), {
        kind: 'run',
        changedAfter: position.questions,
        spaceId,
      })
    : null
  const snapshot =
    db().query<{ value: number }, []>('SELECT value FROM collect_change_counter').get()?.value ?? 0
  const questionRootIds = rootIdsForQuestionRows(changedQuestions?.items ?? [])
  where.push(`(
    EXISTS (
      SELECT 1 FROM run changed_run
       WHERE (changed_run.record_id=r.record_id OR changed_run.parent_run_record_id=r.record_id)
         AND changed_run.change_seq>? AND changed_run.change_seq<=?
    )${questionRootIds.length ? ` OR r.record_id IN (${questionRootIds.map(() => '?').join(',')})` : ''}
  )`)
  args.push(position.run, snapshot, ...questionRootIds)
  return encodeRunChangeCursor({
    run: snapshot,
    questions: changedQuestions?.cursor ?? position.questions ?? '0',
  })
}

function liveListingClauses(enabled: boolean): string[] {
  return enabled
    ? [
        `EXISTS (
          SELECT 1 FROM run live_member
           WHERE (live_member.record_id = r.record_id OR live_member.parent_run_record_id = r.record_id)
             AND live_member.status IN ${LIVE_RUN_STATUS_SQL}
        )`,
      ]
    : []
}

function listingMemberJoin(rootAlias: string, live: boolean): string {
  if (!live) return currentRunMemberJoin(rootAlias)
  return `JOIN run current_run ON current_run.record_id = (
    SELECT member.record_id FROM run member
     WHERE member.record_id = ${rootAlias}.record_id OR member.parent_run_record_id = ${rootAlias}.record_id
     ORDER BY CASE WHEN member.status IN ${LIVE_RUN_STATUS_SQL} THEN 0 ELSE 1 END,
              member.turn DESC, member.number DESC LIMIT 1
  )`
}

function listingLimit(
  value: string | undefined,
  json: boolean,
  live: boolean,
  changedAfter: string | null,
): number | null {
  if (changedAfter !== null) return null
  if (value === undefined && live) return null
  return Number(value ?? (json ? 100000 : 20))
}

function listingLimitSql(limit: number | null): string {
  return limit === null ? '' : ' LIMIT ?'
}

function listingLimitBindings(limit: number | null): number[] {
  return limit === null ? [] : [limit]
}

function unscoredListingClauses(enabled: boolean, where: string[]): { cte: string; join: string } {
  if (!enabled) return { cte: '', join: '' }
  const owedWhere = UNSCORED_WHERE.replaceAll('r.', 'owed.').replaceAll('s.', 'owed_score.')
  where.push(`EXISTS (
    SELECT 1 FROM failover_chain chain
    JOIN run owed ON owed.record_id = chain.root_id
    LEFT JOIN score owed_score ON owed_score.run_record_id = owed.record_id
    WHERE chain.origin_id = final.origin_id AND ${owedWhere}
  )`)
  return {
    cte: `WITH RECURSIVE failover_chain(origin_id, root_id) AS (
      SELECT root.record_id, root.record_id FROM run root WHERE root.parent_run_record_id IS NULL
      UNION ALL
      SELECT chain.origin_id, successor.record_id
        FROM failover_chain chain
        JOIN run successor ON successor.record_id = (
          SELECT next.record_id FROM run next
           WHERE next.automatic_failover = 1
             AND next.retry_of_record_id = (
               SELECT member.record_id FROM run member
                WHERE member.record_id = chain.root_id OR member.parent_run_record_id = chain.root_id
                ORDER BY member.turn DESC, member.number DESC LIMIT 1
             )
           ORDER BY next.number LIMIT 1
        )
    ), final_failover(origin_id, root_id) AS (
      SELECT chain.origin_id, chain.root_id
        FROM failover_chain chain
       WHERE NOT EXISTS (
         SELECT 1 FROM run next
          WHERE next.automatic_failover = 1
            AND next.retry_of_record_id = (
              SELECT member.record_id FROM run member
               WHERE member.record_id = chain.root_id OR member.parent_run_record_id = chain.root_id
               ORDER BY member.turn DESC, member.number DESC LIMIT 1
            )
       )
    )`,
    join: 'JOIN final_failover final ON final.origin_id = r.record_id',
  }
}

function publishUnknownRuns(input: {
  ids: string[]
  recordIds: string[]
  publish(data: unknown): string
  log(value: string): void
}): void {
  for (const id of input.ids)
    input.log(input.publish({ number: Number(id), status: 'unknown', unknown: true }))
  for (const value of input.recordIds) {
    const parsed = classifyRunIdentifier(value)
    input.log(
      input.publish(
        parsed?.kind === 'record-id'
          ? { record_id: value, status: 'unknown', unknown: true }
          : { number: Number(value), status: 'unknown', unknown: true },
      ),
    )
  }
}

function publishJson(
  json: boolean,
  jsonV1: boolean,
  rows: Array<Record<string, unknown>>,
  unknownIds: string[],
  unknownRecordIds: string[],
  changeSnapshot: string | null,
  log: (...values: unknown[]) => void,
): boolean {
  if (!json) return false
  const publish = (data: unknown) =>
    JSON.stringify(jsonV1 ? data : { schema_version: 2, kind: 'run', data })
  for (const row of rows) log(publish(row))
  publishUnknownRuns({
    ids: unknownIds,
    recordIds: unknownRecordIds,
    publish,
    log,
  })
  publishChangeCursor(changeSnapshot, log)
  return true
}

function publishHumanListing(
  rows: Array<Record<string, unknown>>,
  unknownIds: string[],
  unknownRecordIds: string[],
  presentation: Pick<RunListingPresentation, 'dur' | 'log' | 'thinOutputWarning'>,
): void {
  const { dur, log, thinOutputWarning } = presentation
  if (!rows.length && !unknownIds.length && !unknownRecordIds.length) {
    log('no runs')
    return
  }
  for (const row of rows) {
    const outcome = outcomeOf(row as OutcomeRow)
    const lifecycle = lifecyclePresentation(row, outcome)
    const identity =
      row.resolved_from === 'turn'
        ? `${row.number} (asked as turn ${row.requested_number})`
        : String(row.number)
    log(
      `${identity.padStart(4)}  ${String((row.failover_chain as string[]).join('→')).padEnd(6)} ${String(row.job).padEnd(14)}` +
        ` ${String(row.status === 'failed' ? lifecycle.status.toUpperCase() : lifecycle.status).padEnd(10)}` +
        ` ${dur(row.latency_ms as number | null).padStart(8)}  ${String(row.prompt_head).slice(0, 60)}` +
        (row.idle ? `  ${row.idle}` : ''),
    )
    if (lifecycle.detail) log(`      ${lifecycle.detail}`)
    if (FAILURE_KINDS_WITH_LISTED_ERROR.has(String(row.failure_kind)))
      log(
        `      ${failureReason(
          row as {
            status: string
            error: string | null
            failure_kind: string | null
            exit_code: number | null
          },
        )}`,
      )
    if (row.failure_kind === 'idle') {
      const reclaimed = row.reclaimed_ms as number | null
      log(`      idle-killed${reclaimed != null ? `; reclaimed ${dur(reclaimed)} of wall` : ''}`)
    }
    reportRouteAndExecutor(row, log)
    const warning = agentWorkValue(String(row.job), () =>
      thinOutputWarning(runListingWarningRow(row)),
    )
    if (warning) log(`      ${warning}`)
  }
  for (const id of [...unknownIds, ...unknownRecordIds])
    log(`${String(id).padStart(4)}  unknown run id`)
}

async function applyListingSpace(
  requestedIds: string[],
  where: string[],
  args: (string | number)[],
) {
  const space = await localRowCommandSpace()
  if (!space) return
  await checkRunCommandSpace(requestedIds)
  const owner = localRowSpaceFilter('r.project_record_id', space)
  where.push(owner.sql)
  args.push(...owner.args)
  return space.spaceId
}

function unknownListingIds(requestedIds: string[]) {
  const knownIds = requestedIds.length
    ? new Set(
        (
          db()
            .query(
              `SELECT record_id FROM run WHERE record_id IN (${requestedIds.map(() => '?').join(',')})`,
            )
            .all(...requestedIds) as { record_id: string }[]
        ).map((row) => row.record_id),
      )
    : new Set<string>()
  return requestedIds.filter((id) => !knownIds.has(id))
}

export async function runListingCommand(
  options: { jsonV1: boolean; changedAfter: string | null },
  flags: RunListingFlags,
  presentation: RunListingPresentation,
): Promise<void> {
  const { has, flag, values } = flags,
    { jsonV1 } = options
  const { log, chainIsStranded, strandedRecovery, processObservation, clock, subscriptionCost } =
    presentation
  const { parseIdleReclaimedMs } = await import('../idle-kill.ts')
  const json = has('json') || options.jsonV1
  const costContext = listingCostContext(json, subscriptionCost)
  const where: string[] = ['r.parent_run_record_id IS NULL']
  if (!json) where.push('r.automatic_failover = 0')
  // Typed as the string/number bindings SQLite accepts.
  const args: (string | number)[] = []
  addExactFilter(where, args, 'r.job = ?', flag('job'))
  addExactFilter(where, args, 'r.agent = ?', flag('agent'))
  const onlyUnscored = has('unscored')
  const { cte: unscoredCte, join: unscoredJoin } = unscoredListingClauses(onlyUnscored, where)
  const sinceFlag = parseRunListSince(flag('since'))
  const requested = resolveRequestedRunIds(values('id'))
  const { ids: requestedIds, unknown: unknownRecordIds } = requested
  const spaceId = await applyListingSpace(requestedIds, where, args)
  // Runs normally presents one canonical row per resumed conversation. If a caller names a child
  // turn, return that conversation rather than falsely reporting an existing run id as unknown.
  applyRequestedRunFilter(requested, sinceFlag, where, args)
  await applySinceListingFilter(sinceFlag, where, args, spaceId)
  const changeSnapshot = await applyChangedAfterFilter(options.changedAfter, where, args, spaceId)
  where.push(...liveListingClauses(has('live')))
  const limit = listingLimit(flag('limit'), json, has('live'), options.changedAfter)
  let rows = db()
    .query(
      `${unscoredCte}
     SELECT r.record_id, r.number, r.started_at, r.agent, r.executor, r.job, r.repo, r.latency_ms, r.vendor_tokens,
            current_run.status, current_run.failure_kind, current_run.error,
            current_run.last_event_at, current_run.started_at AS current_started_at,
            current_run.latency_ms AS current_latency_ms,
            current_run.number AS live_member_number, current_run.status AS live_member_status,
            current_run.record_id AS live_member_id, current_run.record_id AS live_member_record_id,
            (SELECT latest.record_id FROM run latest
              WHERE latest.record_id = r.record_id OR latest.parent_run_record_id = r.record_id
              ORDER BY latest.turn DESC, latest.number DESC LIMIT 1) AS latest_member_record_id,
            current_run.agent AS current_agent,
            current_run.job AS current_job, current_run.agent_pid AS current_agent_pid,
            current_run.agent_start_time AS current_agent_start_time,
            current_run.host_wait_since,
            s.delivery, s.quality,
            COALESCE(r.label, r.prompt_head) AS prompt_head, r.route_reason, r.sandbox
            ${
              json
                ? ', r.cwd, r.session_id, r.started_by_user_id, r.model_calls, r.peak_call_tokens, r.quota_used_percent_start, r.quota_used_percent_end, r.quota_window_minutes, r.quota_resets_at, r.vendor_cost_usd, r.vendor_estimated_cost_usd, r.vendor_cost_source, r.probe, r.exit_code, r.input_tree, r.head_commit, r.review_ref,' +
                  ' r.prompt_path, r.branch, r.branch_kept, r.branch_kept_tip, r.retry_of_record_id, r.launch_key, r.evidence_excluded, r.resource_cpu_ms, r.resource_peak_rss_bytes, r.resource_samples, r.resource_source'
                : ''
            }
       FROM run r
       ${unscoredJoin}
       ${listingMemberJoin('r', has('live'))}
       LEFT JOIN score s ON s.run_record_id = r.record_id
            ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY r.number DESC${listingLimitSql(limit)}`,
    )
    .all(...args, ...listingLimitBindings(limit)) as Record<string, unknown>[]
  rows = await listingConversations(rows, {
    json,
    costContext,
    chainIsStranded,
    strandedRecovery,
  })
  // Unknown means absent from orch, not merely absent from this presentation
  // (for example because an id names a child turn or another filter excludes
  // it). Omission and non-existence are different facts for machine callers.
  const unknownIds = unknownListingIds(requestedIds)
  if (requestedIds.length) {
    const rootByRequested = new Map(
      (
        db()
          .query(
            `SELECT record_id requested_id, record_id requested_record_id, number requested_number,
                    COALESCE(parent_run_record_id,record_id) root_id
         FROM run WHERE record_id IN (${requestedIds.map(() => '?').join(',')})`,
          )
          .all(...requestedIds) as {
          requested_id: string
          requested_record_id: string
          requested_number: number
          root_id: string
        }[]
      ).map((requested) => [requested.requested_id, requested]),
    )
    const requestedRoots = requestedIds.flatMap((requestedId) => {
      const requested = rootByRequested.get(requestedId)
      return requested === undefined ? [] : [requested]
    })
    rows = rows.flatMap((row) =>
      requestedRoots
        .filter((requested) => requested.root_id === String(row.record_id))
        .map((requested) => ({
          ...row,
          requested_id: requested.requested_id,
          requested_record_id: requested.requested_record_id,
          requested_number: requested.requested_number,
          resolved_from: requested.requested_id === String(row.record_id) ? 'root' : 'turn',
        })),
    )
  }
  // Every listed row can be a failure awaiting a successor, so one read over
  // all of them answers for all of them, rather than one query per row.
  rows = withFailoverWatch(rows)
  const processSamples = processSamplesForRows(rows, processObservation.sampleProcesses)
  rows = rows.map((row) =>
    listedLiveState(
      row,
      processSamples,
      clock(),
      has('live'),
      processObservation.processStartTime,
      parseIdleReclaimedMs,
    ),
  )

  if (publishJson(json, jsonV1, rows, unknownIds, unknownRecordIds, changeSnapshot, log)) return

  publishHumanListing(rows, unknownIds, unknownRecordIds, presentation)
}
