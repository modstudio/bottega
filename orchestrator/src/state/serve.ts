/**
 * What a dashboard needs, as functions.
 *
 * This concern no longer SERVES one - hub does, and it reads these through
 * `bottega run state` and `bottega run show`. Two pages both claiming to show agent scores
 * would drift, and this codebase has already paid for that once: its stats
 * command and its dashboard read 96% on review-lens while the router, counting
 * failures, was using 69%. One page, one scoreboard.
 */

import { existsSync, readFileSync } from 'node:fs'
import type {
  RunDetailReviewFinding,
  RunDetailReviewLens,
} from '../../../shared/review-presentation.ts'
import { AGENTS, refreshAgents } from '../agent/agent-registry.ts'
import { readAskServerFailure } from '../ask/ask-failure.ts'
import { summarizeAskServer } from '../ask/ask-lifecycle.ts'
import { db } from '../database/db.ts'
import { liveOperationalStatusFromEvents, readEventLog, runEventsPath } from '../events.ts'
import { runTotals } from '../evidence/evidence-query.ts'
import { JOBS } from '../jobs/jobs.ts'
import { messagesForRun, receiptMessagesForArchitect } from '../mailbox/mailbox.ts'
import { summary as metricSummary } from '../metric/metric.ts'
import { projectAt } from '../project/projects.ts'
import { questionsForRun } from '../question-store/question-store-read.ts'
import { reviewCalibration } from '../review/review-calibration.ts'
import { evidenceModel } from '../route/evidence-model.ts'
import { candidates, scoreboard } from '../route/route.ts'
import { questionsForRunChain } from '../run/question-open.ts'
import { rulingStatus } from '../run/question-vocabulary.ts'
import { runArtifactsDir, runScratchDir } from '../run/run-artifacts.ts'
import { closeStaleChainQuestions, reapStale } from '../run/run-liveness.ts'
import { type SubscriptionCostContext, withReportedCost } from '../run/run-subscription-cost.ts'
import { subscriptionCostFacts } from '../run/run-subscription-cost-store.ts'
import { terminalSharedGitConfigForRecordedRun } from '../run/shared-git-config-run.ts'
import {
  agentExecutionStatsSql,
  excludeReleaseCheckoutSql,
} from '../run/synthetic-lifecycle-job.ts'
import { registerStandardRuntime } from '../runtime/runtime-registration.ts'
import { guide } from './guide.ts'

registerStandardRuntime()

const jsonArray = (value: unknown) =>
  typeof value === 'string' ? (JSON.parse(value) as unknown[]) : []

const calibrateStateReview =
  (d: ReturnType<typeof db>) =>
  ({ lens, agent, model }: { lens: string; agent: string; model: string }) =>
    reviewCalibration(lens, agent, model, AGENTS[agent]?.baseUrl, d)

function normalizedStateReviewModels(
  rows: { lens: string; agent: string; model: string }[],
): { lens: string; agent: string; model: string }[] {
  const identities = new Map<string, { lens: string; agent: string; model: string }>()
  for (const row of rows) {
    const model = evidenceModel(row.model, AGENTS[row.agent]?.baseUrl)
    identities.set(`${row.lens}\0${row.agent}\0${model}`, { ...row, model })
  }
  return [...identities.values()]
}

function reviewsForRun(runId: string): RunDetailReviewLens[] {
  const lenses = db()
    .query(
      `SELECT l.*, run.record_id AS run_record_id,
              r.number AS review_number, r.project_record_id AS review_project_record_id,
              r.recorded_at, r.completed_at,
              r.tier, r.patch_id, r.commit_message
         FROM review_lens l JOIN review r ON r.record_id=l.review_record_id JOIN run ON run.record_id=l.run_record_id
        WHERE l.run_record_id=? ORDER BY r.recorded_at DESC, r.number DESC, run.number DESC`,
    )
    .all(runId) as {
    record_id: string
    review_record_id: string
    run_record_id: string
    review_number: number
    review_project_record_id: string | null
    lens: string
    agent: string
    model: string | null
    tree_inspected: string | null
    reviewed_tree: string | null
    standards_read: string
    files_covered: string
    commands_run: string
    could_not_verify: string
    mcp_tools: string
    docs_read: string
    substitutes: string
    reproduced: string | null
    coverage: string | null
    limits: string | null
    overlap: string | null
    recorded_at: string
    completed_at: string | null
    tier: number | null
    patch_id: string | null
    commit_message: string | null
  }[]
  return lenses.map((lens) => ({
    id: lens.record_id,
    reviewId: lens.review_record_id,
    runId: lens.run_record_id,
    reviewNumber: lens.review_number,
    lens: lens.lens,
    agent: lens.agent,
    model: lens.model,
    treeInspected: lens.tree_inspected,
    reviewedTree: lens.reviewed_tree,
    standardsRead: jsonArray(lens.standards_read),
    filesCovered: jsonArray(lens.files_covered),
    commandsRun: jsonArray(lens.commands_run),
    couldNotVerify: jsonArray(lens.could_not_verify),
    mcpTools: jsonArray(lens.mcp_tools),
    docsRead: jsonArray(lens.docs_read),
    substitutes: jsonArray(lens.substitutes),
    reproduced: lens.reproduced,
    coverage: lens.coverage,
    limits: lens.limits,
    overlap: lens.overlap,
    reviewProjectId: lens.review_project_record_id,
    recordedAt: lens.recorded_at,
    completedAt: lens.completed_at,
    tier: lens.tier,
    patchId: lens.patch_id,
    commitMessage: lens.commit_message,
    findings: db()
      .query(
        `SELECT record_id AS id, review_record_id AS reviewId,
                review_lens_record_id AS reviewLensId, ordinal,
                severity, location, evidence, proposed_correction AS proposedCorrection,
                disposition, rejection_category AS rejectionCategory,
                triaged_severity AS triagedSeverity, triaged_at AS triagedAt
           FROM review_finding WHERE review_lens_record_id=? ORDER BY ordinal`,
      )
      .all(String(lens.record_id)) as RunDetailReviewFinding[],
  }))
}

/** Full detail for one run: the whole prompt and the whole reply, read from disk. */
export async function runDetail(
  id: string,
  receipt = false,
  options: { subscriptionCost?: SubscriptionCostContext } = {},
) {
  const row = db()
    .query(
      `SELECT r.number AS id, r.record_id, r.agent, r.job, r.cwd, r.latency_ms, r.vendor_tokens, r.status,
            r.failure_kind, r.probe, r.evidence_excluded, r.error, r.input_tree, r.head_commit,
            r.reply_head, r.reply_tree, r.close_out_outcome, r.session_id,
            r.credential_id, r.credential_payer, r.credential_binding,
            r.changed_paths, r.tests_ran, r.tests_passed, r.tests_claim_disagrees,
            r.review_ref, r.doc_revisions, r.canon_sha, r.cursor_record_id, r.step_slug,
            r.sandbox, r.sandbox_reason,
            r.prompt_path, r.output_path, r.mcp, r.mcp_server, r.mcp_connected, r.mcp_error,
            r.branch_kept, r.branch_kept_tip,
            r.provisioning_kind, r.provisioning_ms, r.provisioning_phases,
            r.provisioning_entries, r.provisioning_entries_limited, r.provisioning_host_load,
            r.provisioning_outcome, r.provisioning_entry_roots,
            r.resource_cpu_ms, r.resource_peak_rss_bytes, r.resource_samples, r.resource_source,
            r.started_at, r.vendor_cost_usd, r.vendor_estimated_cost_usd, r.vendor_cost_source,
            s.delivery, s.quality, s.fidelity, s.note, s.scored_at
       FROM run r
       LEFT JOIN score s ON s.run_record_id = r.record_id WHERE r.record_id = ?`,
    )
    .get(id) as Record<string, unknown> | null
  if (!row) return null
  const detailRow = withReportedCost(
    row,
    options.subscriptionCost ?? {
      facts: subscriptionCostFacts(),
      prices: {},
    },
  )
  const { cursor_record_id: cursorRecordId, step_slug: stepSlug, ...visibleDetailRow } = detailRow
  const read = (p: unknown) =>
    typeof p === 'string' && existsSync(p) ? readFileSync(p, 'utf8') : null
  const eventsPath = runEventsPath(id)
  const events = existsSync(eventsPath) ? readEventLog(eventsPath) : null
  const identity = db()
    .query(
      `SELECT subject.parent_run_record_id, root.number root_id,
              root.record_id root_record_id
         FROM run subject JOIN run root ON root.record_id=COALESCE(subject.parent_run_record_id, subject.record_id)
        WHERE subject.record_id=?`,
    )
    .get(id) as { parent_run_record_id: string | null; root_id: number; root_record_id: string }
  const rootId = identity.root_record_id
  const messages = receipt ? receiptMessagesForArchitect(id) : messagesForRun(id)
  const audit = db()
    .query(
      `SELECT subject.number AS run_id, subject.record_id AS run_record_id,
              root.number AS root_id, root.record_id AS root_record_id,
              turn.number AS turn_id, turn.record_id AS turn_record_id, action,
            COALESCE(actor_session, 'anonymous (no session id)') actor_session,
            at, reason
       FROM run_mutation_audit audit
       JOIN run subject ON subject.record_id=audit.run_record_id
       JOIN run root ON root.record_id=audit.root_run_record_id
       LEFT JOIN run turn ON turn.record_id=audit.turn_run_record_id
       WHERE audit.root_run_record_id=? ORDER BY at, audit.rowid`,
    )
    .all(rootId)
  const questions = (await questionsForRunChain(db(), rootId)).map((question) => {
    const { number, run_number, ...row } = question as Record<string, unknown> & {
      number: number
      run_number: number
    }
    return { id: number, run_id: run_number, ...row }
  })
  return {
    ...visibleDetailRow,
    ...(cursorRecordId === null ? {} : { cursor: cursorRecordId }),
    ...(stepSlug === null ? {} : { step: stepSlug }),
    requested_id: id,
    resolved_from: identity.parent_run_record_id === null ? 'root' : 'turn',
    root_id: identity.root_id,
    root_record_id: identity.root_record_id,
    changed_paths: typeof row.changed_paths === 'string' ? JSON.parse(row.changed_paths) : null,
    provisioning_phases:
      typeof row.provisioning_phases === 'string' ? JSON.parse(row.provisioning_phases) : null,
    provisioning_host_load:
      typeof row.provisioning_host_load === 'string'
        ? JSON.parse(row.provisioning_host_load)
        : null,
    provisioning_entry_roots:
      typeof row.provisioning_entry_roots === 'string'
        ? JSON.parse(row.provisioning_entry_roots)
        : null,
    project: typeof row.cwd === 'string' ? (projectAt(row.cwd)?.name ?? null) : null,
    scoreAxes: JOBS[String(row.job)]?.needs.writesRepo
      ? ['delivery', 'quality', 'fidelity']
      : ['delivery', 'quality'],
    prompt: read(row.prompt_path),
    output: read(row.output_path),
    ...liveOperationalStatusFromEvents(events ?? []),
    ask_server: summarizeAskServer(
      events,
      readAskServerFailure(runScratchDir(id)) ?? readAskServerFailure(runArtifactsDir(id)),
    ),
    reviews: reviewsForRun(id),
    messages,
    audit,
    questions: questions.map((question) => {
      const row = question as unknown as Record<string, unknown> & {
        overturned_at: string | null
        answered_at: string | null
      }
      return { ...row, ruling_status: rulingStatus(row.overturned_at, row.answered_at) }
    }),
    // Runs recorded before prompts were kept on disk have only the head.
    promptTruncated: !row.prompt_path,
  }
}

async function liveRunState(database: ReturnType<typeof db>) {
  const rows = database
    .query(
      `SELECT run.number id, run.record_id,
            root.number root_id,
            root.record_id root_record_id,
            run.agent, run.job, run.repo, run.cwd, run.started_at,
            COALESCE(run.label, run.prompt_head) AS prompt_head, run.status
       FROM run JOIN run root ON root.record_id=COALESCE(run.parent_run_record_id,run.record_id)
       WHERE run.status IN ('running','asking') AND ${excludeReleaseCheckoutSql('run.job')} ORDER BY run.number DESC`,
    )
    .all() as Array<
    Record<string, unknown> & {
      id: number
      root_id: number
      record_id: string
      status: string
    }
  >
  const live = await Promise.all(
    rows.map(async (run) => {
      const openQuestions = (await questionsForRun(database, run.record_id)).filter(
        ({ answered_at, closed_at }) => answered_at === null && closed_at === null,
      ).length
      return {
        ...run,
        open_questions: openQuestions,
        waiting: run.status === 'asking' && openQuestions > 0,
      }
    }),
  )
  return live.sort((a, b) => Number(b.waiting) - Number(a.waiting) || Number(b.id) - Number(a.id))
}

/**
 * How far back the activity counters look. Null means all of it.
 *
 * Only the COUNTERS and agent health take a window. The routing matrix, the
 * guide and the per-repo tallies deliberately do not: they are the evidence
 * base, MIN_SAMPLE counts the whole corpus, and a matrix narrowed to "today"
 * would report that an agent has no runs while the router is confidently using
 * twenty-six of them. They also live on a different tab, so the control cannot
 * imply otherwise.
 */
export async function state(sinceDays: number | null = null) {
  // Hub refreshes this snapshot on its minute tick. Make that the explicit
  // boundary at which a long-lived process adopts registry changes.
  refreshAgents()
  const d = db()
  const since = sinceDays ? new Date(Date.now() - sinceDays * 86_400_000).toISOString() : '0000'
  // Age is a reaping criterion, not a display one. Filtering the panel by the
  // same cutoff as well made a genuinely live long run disappear from "in
  // flight" without ever becoming stale: reapStale had left it alone because
  // its pid was alive, and then the view hid it. Sweep first, then show
  // whatever is still marked running.
  reapStale(d, terminalSharedGitConfigForRecordedRun)
  await closeStaleChainQuestions(d, { throttled: true })

  /**
   * ASKING RUNS ARE LIVE, and are the ones most worth seeing.
   *
   * This listed only `status='running'`, which hid the single thing on the page
   * that needs a person: a worker that stopped to get a decision is waiting on
   * the reader, indefinitely, and was invisible while every run that needed
   * nothing from anyone was shown. It is also the state that costs most to
   * leave alone — the worker is holding a whole session, with everything it has
   * read, until somebody rules.
   *
   * `waiting` MEANS AN UNANSWERED QUESTION, not merely the status word.
   *
   * A turn that asked keeps `asking` as its own outcome for ever — that is what
   * it did — so a chain answered an hour ago still has rows saying `asking`
   * whose questions are long since ruled on. Reading the status alone put three
   * such rows at the top of the page demanding attention nobody owed, which is
   * how a panel that is supposed to surface the one urgent thing teaches people
   * to ignore it.
   *
   * So a row waits only while something is genuinely unanswered, and the count
   * is carried beside it so the page can say how many.
   */
  const live = await liveRunState(d)

  const stale = (d.query(`SELECT COUNT(*) n FROM run WHERE status='stale'`).get() as { n: number })
    .n

  // One cell per agent × job, from the router's own scoreboard rather than a
  // second query. This used to filter status='ok' and reported grok on
  // review-lens at 96% while the router, counting six failures, was using 69%.
  const matrix = scoreboard().map((c) => ({
    job: c.job,
    promptBucket: c.promptBucket,
    agent: c.agent,
    // `judged`, not `scored`: it counts failures too, and a key that keeps the
    // old name while changing meaning is how the page came to render
    // "36/32 scored" — more judgments than runs, which is nonsense on sight.
    runs: c.runs,
    judged: c.evidence,
    failures: c.failures,
    pts: c.score === null ? 0 : c.score * c.evidence,
    lat: c.latencyMs,
    toks: c.tokens,
  }))

  const byRepo = d
    .query(
      `SELECT COALESCE(r.repo,'—') repo, r.agent, COUNT(*) runs,
            SUM(COALESCE(r.vendor_tokens,0)) toks
       FROM run r WHERE r.status='ok' AND r.probe=0 AND ${agentExecutionStatsSql('r')}
      GROUP BY r.repo, r.agent ORDER BY runs DESC`,
    )
    .all()

  // Windowed. A lifetime `failed` and `stale` can only ever go up, so the
  // counters that would show a fix working stay frozen at the pre-fix number:
  // the nine stale runs all predate the try/finally, and would have sat on this
  // band for ever announcing a bug that no longer exists.
  //
  // Doctor prints the same scored/voided/unscored buckets from runTotals();
  // a second query here is how a no-verdict void vanished from one surface
  // and not the other.
  const counted = runTotals(sinceDays ? since : undefined)
  const { unscored, ...totals } = counted

  // The runs tab counts everything ever, whatever the band is showing, so the
  // badge on it does not change meaning when the window does.
  const allTimeRuns = (
    d.query(`SELECT COUNT(*) n FROM run r WHERE ${agentExecutionStatsSql('r')}`).get() as {
      n: number
    }
  ).n

  // A first run has no metric table, which is not a fault. Anything else is,
  // and the dashboard has been through this once already: a swallowed render
  // error is a panel that is silently always empty. Report it in the payload so
  // the page can say so instead of showing nothing.
  let metric = null
  let metricError: string | null = null
  try {
    metric = metricSummary(14)
  } catch (e) {
    const m = (e as Error).message
    if (!/no such table/i.test(m)) metricError = m
  }

  // Agent health: what the gate and the vendors are doing to availability.
  // A quota or auth failure needs a person, so it is surfaced rather than
  // left to be inferred from a run that merely says "failed".
  const health = Object.keys(AGENTS).map((name) => {
    const c = candidates('summarize').find((x) => x.agent === name)
    const l = d
      .query(
        `SELECT status, failure_kind, started_at,
              (julianday('now') - julianday(started_at)) * 1440 AS mins_ago
         FROM run WHERE agent = ? AND status IN ('ok','failed') AND started_at >= ?
        ORDER BY number DESC LIMIT 1`,
      )
      .get(name, since) as { status: string; failure_kind: string | null; mins_ago: number } | null
    return {
      agent: name,
      billing: AGENTS[name]!.billing,
      cooling: c?.cooling ?? null,
      lastStatus: l?.status ?? null,
      lastKind: l?.failure_kind ?? null,
      minsAgo: l?.mins_ago ?? null,
    }
  })

  const spawns = d
    .query(`SELECT decision, why, COUNT(*) n FROM spawn GROUP BY decision, why ORDER BY n DESC`)
    .all()

  const reviewModels = d
    .query(
      `SELECT DISTINCT lens, agent, model FROM review_lens
      WHERE model IS NOT NULL ORDER BY lens, agent, model`,
    )
    .all() as { lens: string; agent: string; model: string }[]
  const reviewCells = normalizedStateReviewModels(reviewModels).map(calibrateStateReview(d))

  return {
    live,
    stale,
    matrix,
    byRepo,
    totals,
    allTimeRuns,
    unscored,
    sinceDays,
    metric,
    metricError,
    guide: guide(),
    health,
    spawns,
    reviewCalibration: reviewCells,
    agents: Object.values(AGENTS).map((a) => ({ name: a.name, billing: a.billing, caps: a.caps })),
    jobs: Object.keys(JOBS),
    now: Date.now(),
  }
}

/**
 * How often a long-lived process re-probes the local endpoint.
 *
 * The health cache is sized for `bottega run start`, which lives for one run. This
 * process lives for days, so without a refresh the dashboard would keep showing
 * a verdict taken at start-up — reporting the local model down for a week after
 * it came back, or up for a week after it went away. A minute is far below the
 * time anyone would tolerate a wrong answer and far above the cost of asking:
 * one HTTP call to a socket on this machine.
 */
