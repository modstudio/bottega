import type { Database } from 'bun:sqlite'
import {
  COLLECT_CHANGE_CURSOR_PROBE,
  type OrchRun,
  type RulingListRow,
} from '../../../shared/orch-contract.ts'
import { newRecordId } from '../../../shared/record/schema.ts'
import { attributeRun, refreshKeyPrefixes } from '../attribute.ts'
import { db, nowIso, writeTransaction } from '../db.ts'
import { intervalOwningProject } from '../interval-project-correction.ts'
import {
  readRunChanges,
  readRuns,
  readWorkflowRulingChanges,
  readWorkflowRulings,
} from '../orch.ts'
import { projectRecordIdFor } from '../project-record-id.ts'
import { projects } from '../projects.ts'
import { intervalTaskRecordIdForUpdate, uniqueTaskRecordIdForKey } from '../task-identity.ts'
import { chunks, type IngestTransaction } from './batches.ts'
import { decideCollectorReplace } from './interval-replace.ts'

export const RUN_INGEST_BATCH_SIZE = 50

/**
 * Delegated agent runs, as intervals.
 *
 * Read through `bottega run list --json` rather than by opening orchestrator.db. The
 * orchestrator owns that file; a second concern reading it directly is how the
 * "a database per concern" line stops being true, and the CLI is a published
 * interface that can keep working when the schema behind it moves.
 */
function questionReplacer(conn: Database) {
  const upsertQuestion = conn.query(
    `INSERT INTO question
      (record_id, space_id, number, run_record_id, root_run_record_id, task_key, task_record_id, session_id, asked_at, answered_at,
       asked_via, answerer_kind, answer_channel, answer_override_code, overturned_at, closed_at, close_reason)
   VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
   ON CONFLICT(record_id) DO UPDATE SET
     space_id       = COALESCE(excluded.space_id, question.space_id),
     number         = excluded.number,
     run_record_id  = excluded.run_record_id,
     root_run_record_id = excluded.root_run_record_id,
     task_key       = excluded.task_key,
     task_record_id = excluded.task_record_id,
     session_id     = excluded.session_id,
     asked_at       = excluded.asked_at,
     answered_at    = excluded.answered_at,
     asked_via      = excluded.asked_via,
     answerer_kind  = excluded.answerer_kind,
     answer_channel = excluded.answer_channel,
     answer_override_code = excluded.answer_override_code,
     overturned_at  = excluded.overturned_at,
     closed_at      = excluded.closed_at,
     close_reason   = excluded.close_reason`,
  )
  const deleteQuestionDeliveries = conn.query(
    `DELETE FROM question_delivery WHERE question_record_id = ?`,
  )
  const insertQuestionDelivery = conn.query(
    `INSERT INTO question_delivery (question_record_id, run_record_id, mode, outcome, at, error)
     VALUES (?,?,?,?,?,?)`,
  )
  const deleteRootQuestions = conn.query(`DELETE FROM question WHERE root_run_record_id = ?`)

  return (run: OrchRun, taskKey: string | null) => {
    deleteRootQuestions.run(run.record_id)
    for (const question of run.questions) {
      upsertQuestion.run(
        question.record_id,
        question.space_id,
        question.id,
        question.run_record_id,
        run.record_id,
        taskKey,
        uniqueTaskRecordIdForKey(conn, taskKey),
        run.session_id,
        question.asked_at,
        question.answered_at,
        question.asked_via,
        question.answerer_kind,
        question.answer_channel,
        question.answer_override_code,
        question.overturned_at,
        question.closed_at,
        question.close_reason,
      )
      deleteQuestionDeliveries.run(question.record_id)
      for (const delivery of question.deliveries) {
        insertQuestionDelivery.run(
          question.record_id,
          delivery.run_record_id,
          delivery.mode,
          delivery.outcome,
          delivery.at,
          delivery.error,
        )
      }
    }
  }
}

function upsertWorkflowQuestions(conn: Database, questions: readonly RulingListRow[]): void {
  const upsert = conn.query(
    `INSERT INTO question
      (record_id,space_id,number,run_record_id,root_run_record_id,workflow_cursor_id,workflow_key,workflow_task_record_id,project,project_record_id,task_key,task_record_id,
       session_id,asked_at,answered_at,asked_via,answerer_kind,answer_channel,answer_override_code,
       overturned_at,closed_at,close_reason)
     VALUES (?,?,?,NULL,NULL,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
     ON CONFLICT(record_id) DO UPDATE SET
       space_id=COALESCE(excluded.space_id,question.space_id),
       number=excluded.number,
       workflow_cursor_id=excluded.workflow_cursor_id,
       workflow_key=excluded.workflow_key,
       workflow_task_record_id=excluded.workflow_task_record_id,
       project=excluded.project,
       project_record_id=COALESCE(excluded.project_record_id,question.project_record_id),
       task_key=excluded.task_key,
       task_record_id=excluded.task_record_id,
       session_id=excluded.session_id,
       asked_at=excluded.asked_at,
       answered_at=excluded.answered_at,
       asked_via=excluded.asked_via,
       answerer_kind=excluded.answerer_kind,
       answer_channel=excluded.answer_channel,
       answer_override_code=excluded.answer_override_code,
       overturned_at=excluded.overturned_at,
       closed_at=excluded.closed_at,
       close_reason=excluded.close_reason`,
  )
  for (const question of questions) {
    // The workflow cursor's display key and task link name the same task.
    const taskRecordId = uniqueTaskRecordIdForKey(conn, question.workflow_key)
    upsert.run(
      question.record_id,
      question.space_id,
      question.id,
      question.workflow_cursor_id,
      question.workflow_key,
      taskRecordId,
      question.project,
      projectRecordIdFor(question.project),
      question.workflow_key,
      taskRecordId,
      question.session_id,
      question.asked_at,
      question.answered_at,
      question.asked_via,
      question.answerer_kind,
      question.answer_channel,
      question.answer_override_code,
      question.overturned_at,
      question.closed_at,
      question.close_reason,
    )
  }
}

export function executionSpans(r: OrchRun, now = Date.now()) {
  return (r.turns ?? [r]).flatMap((turn) => {
    const start = new Date(turn.started_at).getTime()
    if (!Number.isFinite(start)) return []
    if (turn.latency_ms == null && turn.status !== 'running') return []
    const end = turn.latency_ms == null ? Math.max(now, start) : start + turn.latency_ms
    return [{ start, end }]
  })
}

export function chainVendorTokens(r: OrchRun): number | null {
  const turns = r.turns ?? [r]
  let total: number | null = null
  for (const turn of turns) {
    if (turn.vendor_tokens != null) total = (total ?? 0) + turn.vendor_tokens
  }
  return total
}

type OrchAttribution = { key: string | null; project: string | null; via: string | null }

type OrchIntervalRow = {
  source: 'orch'
  ref: string
  start_at: string
  end_at: string
  task_key: string | null
  project: string | null
  agent: string | null
  job: string | null
  vendor_tokens: number
  vendor_cost_usd: number | null
  via: string | null
  open: number
  session_id: string | null
  user_id: string | null
}

type ComparableOrchIntervalRow = OrchIntervalRow & {
  task_record_id: string | null
  project_record_id: string | null
}

type StoredOrchIntervalRow = ComparableOrchIntervalRow & { record_id: string }

function sameOrchInterval(existing: StoredOrchIntervalRow, recomputed: ComparableOrchIntervalRow) {
  return (
    existing.end_at === recomputed.end_at &&
    existing.task_key === recomputed.task_key &&
    existing.task_record_id === recomputed.task_record_id &&
    existing.project === recomputed.project &&
    existing.project_record_id === recomputed.project_record_id &&
    existing.agent === recomputed.agent &&
    existing.job === recomputed.job &&
    existing.vendor_tokens === recomputed.vendor_tokens &&
    existing.vendor_cost_usd === recomputed.vendor_cost_usd &&
    existing.via === recomputed.via &&
    existing.open === recomputed.open &&
    existing.session_id === recomputed.session_id &&
    existing.user_id === recomputed.user_id
  )
}

type OrchTurnLike = {
  number: number
  record_id: string
  started_at: string
  latency_ms: number | null
  status: string
  vendor_tokens: number | null
  vendor_cost_usd: number | null
}

function orchIntervalRow(
  run: OrchRun,
  turn: OrchTurnLike,
  attribution: OrchAttribution,
  now: number,
): { status: 'skip'; close: boolean } | { status: 'row'; value: OrchIntervalRow } {
  const start = new Date(turn.started_at).getTime()
  if (!Number.isFinite(start)) return { status: 'skip', close: false }
  if (turn.latency_ms == null && turn.status !== 'running')
    return { status: 'skip', close: !run.turns }
  const end = turn.latency_ms == null ? Math.max(now, start) : start + turn.latency_ms
  return {
    status: 'row',
    value: {
      source: 'orch',
      ref: run.turns ? `orch:${run.record_id}:turn:${turn.record_id}` : `orch:${run.record_id}`,
      start_at: new Date(start).toISOString(),
      end_at: new Date(end).toISOString(),
      task_key: attribution.key,
      project: attribution.project,
      agent: run.agent,
      job: run.job,
      vendor_tokens: turn.vendor_tokens ?? 0,
      vendor_cost_usd: turn.vendor_cost_usd,
      via: attribution.via,
      open: turn.latency_ms == null ? 1 : 0,
      session_id: run.session_id,
      user_id: run.started_by_user_id ?? null,
    },
  }
}

function applyOrchReplace(
  conn: Database,
  existing: StoredOrchIntervalRow[],
  recomputed: readonly OrchIntervalRow[],
  preservedRefs: ReadonlySet<string> = new Set(),
): { written: number; unchanged: number; skippedUnlinked: number } {
  const linked = recomputed.map((row) => {
    const current = existing.find(
      (candidate) =>
        candidate.source === row.source &&
        candidate.ref === row.ref &&
        candidate.start_at === row.start_at,
    )
    return {
      ...row,
      task_record_id: current
        ? intervalTaskRecordIdForUpdate(conn, current.record_id, row.task_key)
        : uniqueTaskRecordIdForKey(conn, row.task_key),
      project_record_id: projectRecordIdFor(row.project),
    }
  })
  const skipped = linked.filter(
    ({ task_record_id, project_record_id }) => !task_record_id && !project_record_id,
  )
  const valid = linked.filter(
    ({ task_record_id, project_record_id }) => task_record_id || project_record_id,
  )
  const keepRefs = new Set([...preservedRefs, ...skipped.map((row) => row.ref)])
  const decision = decideCollectorReplace<ComparableOrchIntervalRow, StoredOrchIntervalRow>(
    existing,
    valid,
    keepRefs,
    sameOrchInterval,
  )
  const update = conn.query(
    `UPDATE interval SET end_at=?, vendor_tokens=?, vendor_cost_usd=?, task_key=?, task_record_id=?,
       project=?, project_record_id=?, agent=?, job=?, via=?, open=?, session_id=?, user_id=?
     WHERE record_id=?`,
  )
  const insert = conn.query(
    `INSERT INTO interval (record_id, task_key, task_record_id, project, project_record_id, source, agent, job, start_at, end_at,
                           claude_tokens, vendor_tokens, vendor_cost_usd, ref, via, open, session_id, user_id)
     VALUES (?, ?, ?, ?, ?, 'orch', ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?)`,
  )
  const remove = conn.query(`DELETE FROM interval WHERE record_id=?`)
  for (const row of decision.updates)
    update.run(
      row.end_at,
      row.vendor_tokens,
      row.vendor_cost_usd,
      row.task_key,
      row.task_record_id,
      row.project,
      row.project_record_id,
      row.agent,
      row.job,
      row.via,
      row.open,
      row.session_id,
      row.user_id,
      row.record_id,
    )
  for (const row of decision.inserts)
    insert.run(
      newRecordId(),
      row.task_key,
      row.task_record_id,
      row.project,
      row.project_record_id,
      row.agent,
      row.job,
      row.start_at,
      row.end_at,
      row.vendor_tokens,
      row.vendor_cost_usd,
      row.ref,
      row.via,
      row.open,
      row.session_id,
      row.user_id,
    )
  for (const recordId of decision.deletes) remove.run(recordId)
  return {
    written: decision.updates.length + decision.inserts.length,
    unchanged: decision.unchanged,
    skippedUnlinked: skipped.length,
  }
}

/** The stored columns `sameOrchInterval` compares; both reads select exactly these. */
const STORED_ORCH_COLUMNS = `record_id, source, ref, start_at, end_at, task_key, task_record_id, project,
  project_record_id, agent, job, vendor_tokens, vendor_cost_usd, via, open, session_id, user_id`

function orchIntervalWriter(conn: Database) {
  const selectChain = conn.query<StoredOrchIntervalRow, [string, string]>(
    `SELECT ${STORED_ORCH_COLUMNS} FROM interval
     WHERE source = 'orch' AND (ref = ? OR ref LIKE ?)`,
  )
  const selectRef = conn.query<StoredOrchIntervalRow, [string]>(
    `SELECT ${STORED_ORCH_COLUMNS} FROM interval WHERE source = 'orch' AND ref = ?`,
  )
  const close = conn.query(`UPDATE interval SET open = 0 WHERE source = 'orch' AND ref = ?`)
  const closeReplaced = conn.query(
    `UPDATE interval SET open = 0
     WHERE source = 'orch' AND open = 1 AND (ref = ? OR ref LIKE ?)`,
  )
  return {
    closeReplaced(retryOf: string) {
      closeReplaced.run(`orch:${retryOf}`, `orch:%:turn:${retryOf}`)
    },
    close(ref: string) {
      close.run(ref)
    },
    replaceChain(
      rootId: string,
      rows: readonly OrchIntervalRow[],
      preservedRefs: ReadonlySet<string>,
    ) {
      return applyOrchReplace(
        conn,
        selectChain.all(`orch:${rootId}`, `orch:${rootId}:turn:%`),
        rows,
        preservedRefs,
      )
    },
    replaceRef(ref: string, rows: readonly OrchIntervalRow[]) {
      return applyOrchReplace(conn, selectRef.all(ref), rows)
    },
  }
}

function ingestOneRun(
  run: OrchRun,
  attribution: OrchAttribution,
  writer: ReturnType<typeof orchIntervalWriter>,
  now: number,
): { rows: number; skipped: number; skippedUnlinked?: number } {
  const turns = run.turns ?? [run]
  if (run.turns) {
    const recomputed: OrchIntervalRow[] = []
    const preservedRefs = new Set<string>()
    let skipped = 0
    for (const turn of turns) {
      const built = orchIntervalRow(run, turn, attribution, now)
      if (built.status === 'skip') {
        preservedRefs.add(`orch:${run.record_id}:turn:${turn.record_id}`)
        skipped++
        continue
      }
      recomputed.push(built.value)
    }
    const written = writer.replaceChain(run.record_id, recomputed, preservedRefs)
    return {
      rows: written.written,
      skipped: skipped + written.unchanged + written.skippedUnlinked,
      ...(written.skippedUnlinked ? { skippedUnlinked: written.skippedUnlinked } : {}),
    }
  }
  const built = orchIntervalRow(run, turns[0]!, attribution, now)
  if (built.status === 'skip') {
    if (built.close) writer.close(`orch:${run.record_id}`)
    return { rows: 0, skipped: 1 }
  }
  const written = writer.replaceRef(`orch:${run.record_id}`, [built.value])
  return written.skippedUnlinked
    ? { rows: 0, skipped: 1, skippedUnlinked: 1 }
    : { rows: written.written, skipped: written.unchanged }
}

function ingestRunRows(
  conn: Database,
  runs: readonly { run: OrchRun; attribution: OrchAttribution }[],
  now: number,
): { rows: number; skipped: number; skippedUnlinked?: number } {
  const writer = orchIntervalWriter(conn)
  const replaceQuestions = questionReplacer(conn)
  let rows = 0
  let skipped = 0
  let skippedUnlinked = 0
  for (const { run, attribution } of runs) {
    replaceQuestions(run, attribution.key)
    // A probe is a smoke test — "reply with ok" — that did no work on
    // anything, so it is not engaged time on any task. A question on it is
    // still a request for a ruling.
    if (run.probe === 1) {
      skipped++
      continue
    }
    // Failover is a new root, not another turn of the run it replaces. The
    // predecessor can therefore fall outside this collect's time window even
    // while its successor is present. Close the predecessor from the handoff
    // itself; waiting to see that old row again leaves its last open sample
    // growing forever. retry_of may name either a root or a resumed child.
    const retryRecordId = run.retry_record_id
    if (retryRecordId) writer.closeReplaced(retryRecordId)
    const result = ingestOneRun(run, attribution, writer, now)
    rows += result.rows
    skipped += result.skipped
    skippedUnlinked += result.skippedUnlinked ?? 0
  }
  return { rows, skipped, ...(skippedUnlinked ? { skippedUnlinked } : {}) }
}

function writeRunIngestBatches(
  runs: readonly { run: OrchRun; attribution: OrchAttribution }[],
  workflowQuestions: readonly RulingListRow[],
  now: number,
  snapshot: string,
  transaction: IngestTransaction = writeTransaction,
  batchSize = RUN_INGEST_BATCH_SIZE,
): { rows: number; skipped: number; skippedUnlinked?: number } {
  transaction((conn) => upsertWorkflowQuestions(conn, workflowQuestions))
  let rows = 0
  let skipped = 0
  let skippedUnlinked = 0
  const batches = chunks(runs, batchSize)
  for (const [index, batch] of batches.entries()) {
    const result = transaction((conn) => {
      const ingested = ingestRunRows(conn, batch, now)
      if (index === batches.length - 1)
        conn
          .query(`INSERT INTO setting (key, value) VALUES ('collect.runs.at', ?)
                    ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
          .run(JSON.stringify(snapshot))
      return ingested
    })
    rows += result.rows
    skipped += result.skipped
    skippedUnlinked += result.skippedUnlinked ?? 0
  }
  return { rows, skipped, ...(skippedUnlinked ? { skippedUnlinked } : {}) }
}

export async function ingestRuns(
  since: string,
  options: {
    transaction?: IngestTransaction
    batchSize?: number
    runReader?: typeof readRuns
    rulingReader?: typeof readWorkflowRulings
  } = {},
): Promise<{ rows: number; skipped: number; skippedUnlinked?: number }> {
  const snapshot = nowIso()
  const [runs, workflowQuestions] = await Promise.all([
    (options.runReader ?? readRuns)(since),
    (options.rulingReader ?? readWorkflowRulings)(since),
  ])
  return ingestRunSourceRows(runs, workflowQuestions, snapshot, options)
}

function ingestRunSourceRows(
  runs: readonly OrchRun[],
  workflowQuestions: readonly RulingListRow[],
  snapshot: string,
  options: { transaction?: IngestTransaction; batchSize?: number },
): { rows: number; skipped: number; skippedUnlinked?: number } {
  refreshKeyPrefixes()
  // Snapshot time, not completion: anything that happens during the read is
  // re-fetched next time. Overlap is cheap; a missed answer is not.
  const now = Date.now()
  const registered = projects()
  const attributed = runs.map((run) => {
    const attribution = attributeRun(run)
    return {
      run,
      attribution: {
        ...attribution,
        project: intervalOwningProject(attribution.project, attribution.key, registered),
      },
    }
  })
  return writeRunIngestBatches(
    attributed,
    workflowQuestions,
    now,
    snapshot,
    options.transaction,
    options.batchSize,
  )
}

export const RUN_CHANGE_CURSOR_SETTING = 'collect.runs.change_seq'
export const RULING_CHANGE_CURSOR_SETTING = 'collect.rulings.change_cursor'

function storedChangeCursor(key: string): string | null {
  return (
    db().query<{ value: string }, [string]>('SELECT value FROM setting WHERE key=?').get(key)
      ?.value ?? null
  )
}

function stampChangeCursor(key: string, cursor: string): void {
  writeTransaction((conn) => {
    conn
      .query(
        `INSERT INTO setting(key,value) VALUES (?,?)
           ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
      )
      .run(key, cursor)
  })
}

/** Read exactly the source changes after the last successful fast pass. */
export async function ingestRunChanges(
  fallbackSince: string,
  options: {
    transaction?: IngestTransaction
    batchSize?: number
    runChangeReader?: typeof readRunChanges
    runReader?: typeof readRuns
    rulingChangeReader?: typeof readWorkflowRulingChanges
    rulingReader?: typeof readWorkflowRulings
  } = {},
): Promise<{ examined: number; rows: number; skipped: number; skippedUnlinked?: number }> {
  const snapshotAt = nowIso()
  const previousRun = storedChangeCursor(RUN_CHANGE_CURSOR_SETTING)
  const previousRuling = storedChangeCursor(RULING_CHANGE_CURSOR_SETTING)
  const [runLeg, rulingLeg] = await Promise.allSettled([
    (async () => {
      const changeReader = options.runChangeReader ?? readRunChanges
      const change = await changeReader(previousRun ?? COLLECT_CHANGE_CURSOR_PROBE)
      const runs =
        previousRun === null ? await (options.runReader ?? readRuns)(fallbackSince) : change.rows
      const result = ingestRunSourceRows(runs, [], snapshotAt, options)
      stampChangeCursor(RUN_CHANGE_CURSOR_SETTING, change.cursor)
      return { rows: runs, result }
    })(),
    (async () => {
      const change = await (options.rulingChangeReader ?? readWorkflowRulingChanges)(
        previousRuling ?? '0',
      )
      const result = ingestRunSourceRows([], change.rows, snapshotAt, options)
      stampChangeCursor(RULING_CHANGE_CURSOR_SETTING, change.cursor)
      return { rows: change.rows, result }
    })(),
  ])
  const failureMessage = (reason: unknown) =>
    reason instanceof Error ? reason.message : String(reason)
  if (runLeg.status === 'rejected' && rulingLeg.status === 'rejected')
    throw new Error(
      `runs leg: ${failureMessage(runLeg.reason)}; rulings leg: ${failureMessage(rulingLeg.reason)}`,
    )
  if (runLeg.status === 'rejected') throw new Error(`runs leg: ${failureMessage(runLeg.reason)}`)
  if (rulingLeg.status === 'rejected')
    throw new Error(`rulings leg: ${failureMessage(rulingLeg.reason)}`)
  const { rows: runs, result: runResult } = runLeg.value
  const { rows: workflowQuestions, result: rulingResult } = rulingLeg.value
  const skippedUnlinked = (runResult.skippedUnlinked ?? 0) + (rulingResult.skippedUnlinked ?? 0)
  return {
    examined: runs.length + workflowQuestions.length,
    rows: runResult.rows + rulingResult.rows,
    skipped: runResult.skipped + rulingResult.skipped,
    ...(skippedUnlinked ? { skippedUnlinked } : {}),
  }
}
