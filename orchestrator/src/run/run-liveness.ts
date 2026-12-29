// concern: run-liveness
import { SESSION_LIVE_MS } from '../../../shared/session-liveness.ts'
/**
 * Knows process and chain liveness, stale transition, audit, and the paired run-record enqueue. Must not know routing, transports, reviews, or CLI adapters.
 */

import type { Database } from 'bun:sqlite'
import { pidAlive } from '../../../shared/process-identity.ts'
import { storeWritesRefused, writeTransaction } from '../database/db.ts'
import { inboxRunQuestions } from '../question-store/question-store-read.ts'
import { machineId } from '../record/machine-identity.ts'
import {
  liveWorktreeSharers,
  teardownTerminalRunResources,
} from '../resources/resource-ownership.ts'
import {
  closeQuestions,
  QUESTION_CLOSE_CHAIN_STALE,
  retireRunChainQuestionDeliveries,
  rootsWithPendingDelivery,
} from './question-close.ts'
import { recordedRunLivenessFacts, runAlive } from './run-alive.ts'
import { auditRunMutation, runMutationAuthority } from './run-authority.ts'
import { abandonedBootstrap, coordinatorSetupDeath, PENDING_BOOTSTRAP_MS } from './run-bootstrap.ts'
import { chainTerminationAtForRoot } from './run-chain.ts'
import { coordinatorSetupError, recordedCoordinatorCause } from './run-coordinator-log.ts'
import { runLeaseState } from './run-lease.ts'
import { STALE_AFTER_MS } from './run-liveness-policy.ts'
import { enqueueRunRecord } from './run-outbox.ts'
import { recordedOwnerProcess } from './run-owner-session-liveness.ts'
import { rollUpRootAndEnqueue } from './run-root-rollup.ts'
import {
  type RecordedRunSharedGitConfigInput,
  sharedGitConfigCheckSkipReason,
} from './shared-git-config-check.ts'
import {
  overwrittenAbandonedAskingTurnDecisions,
  reconcileOverwrittenAbandonedAskingTurns,
  reconcileSupersededAskingTurns,
  supersededAskingTurnDecisions,
} from './superseded-asking-turn-store.ts'

/** The common bound for callers following a detached run to its terminal state. */
export const RUN_FOLLOW_TIMEOUT_MS = STALE_AFTER_MS + 60_000

type LiveRunRow = {
  record_id: string
  status: string
  pid: number | null
  executor: 'external' | 'harness'
  session_id: string | null
  started_at: string
  session_last_seen: string | null
  harness_wall_bound_ms: number | null
}

function liveRunRows(database: Database): LiveRunRow[] {
  return database
    .query(
      `SELECT record_id,status,pid,executor,session_id,started_at,harness_wall_bound_ms,
              (SELECT last_seen FROM session_seen WHERE session_id=run.session_id) session_last_seen
         FROM run WHERE status IN ('running','asking')`,
    )
    .all() as LiveRunRow[]
}

function liveRunIdsFromRows(rows: readonly LiveRunRow[], database: Database, now: number) {
  return new Set(
    rows
      .filter((row) =>
        runAlive({
          status: row.status,
          lease: runLeaseState(row.record_id),
          pidAlive: pidAlive(row.pid),
          ...recordedRunLivenessFacts(
            row,
            now,
            SESSION_LIVE_MS,
            recordedOwnerProcess(database, row.session_id, now),
          ),
        }),
      )
      .map((row) => row.record_id),
  )
}

/** Return the ids of runs whose shared process and session facts say they are alive. */
export function liveRunIds(database: Database, now = Date.now()): Set<string> {
  return liveRunIdsFromRows(liveRunRows(database), database, now)
}

/** Return the ids of running (not asking) runs whose process and session facts say alive. */
export function runningLiveRunIds(database: Database, now = Date.now()): Set<string> {
  const rows = liveRunRows(database)
  return liveRunIdsFromRows(
    rows.filter((row) => row.status === 'running'),
    database,
    now,
  )
}

/**
 * When the terminal outcome of a conversation chain became observable.
 *
 * A root may inherit the last child's status, but it does not inherit that
 * child's timing. Read the terminal member itself: root arithmetic can put a
 * failure hours before or after it actually happened. Until the schema holds
 * an explicit terminal timestamp, a member without latency has no supportable
 * terminal time and returns null.
 */
export function chainTerminationAt(database: Database, memberId: string): string | null {
  const member = database
    .query('SELECT record_id, parent_run_record_id FROM run WHERE record_id=?')
    .get(memberId) as {
    record_id: string
    parent_run_record_id: string | null
  } | null
  if (!member) return null
  const rootId = member.parent_run_record_id ?? member.record_id
  return chainTerminationAtForRoot(database, rootId)
}

/** Append a terminal check result and serialize that same state for the hosted record. */
export function recordRunSharedGitConfigHeader(
  database: Database,
  runId: string,
  header: string,
  machine: string,
  finishedAt: string,
): void {
  writeTransaction(() => {
    database.query("UPDATE run SET error=error || '\n' || ? WHERE record_id=?").run(header, runId)
    enqueueRunRecord(database, runId, machine, finishedAt)
  }, database)
}

function rollUpReapedRoots(
  database: Database,
  ended: string[],
  setupDeathIds: Set<string>,
  machine: string,
  finishedAt: string,
): void {
  const roots = database
    .query(
      `SELECT DISTINCT COALESCE(ended.parent_run_record_id, ended.record_id) AS root_record_id,
        (SELECT last.record_id FROM run last
          WHERE last.record_id = COALESCE(ended.parent_run_record_id, ended.record_id)
             OR last.parent_run_record_id = COALESCE(ended.parent_run_record_id, ended.record_id)
          ORDER BY last.turn DESC, last.number DESC LIMIT 1) AS last_record_id
      FROM run ended WHERE ended.record_id IN (${ended.map(() => '?').join(',')})`,
    )
    .all(...ended) as { root_record_id: string; last_record_id: string }[]
  for (const { root_record_id, last_record_id } of roots) {
    writeTransaction(() => {
      rollUpRootAndEnqueue(
        database,
        root_record_id,
        preservedFailureKindTurnId(setupDeathIds, last_record_id),
        machine,
        finishedAt,
        false,
      )
    }, database)
  }
}

/**
 * A run only writes its terminal state on the normal path, so a process that is
 * killed — or whose session ends — leaves its row claiming to be live for ever.
 * Those rows inflate "in flight" and hide in `--unscored`, so they are swept to
 * a distinct status rather than silently counted as either running or failed.
 *
 * Current runs are alive exactly while their coordinator lease is held. Rows
 * predating the lease fall back to their recorded PID; elapsed time is never a
 * liveness signal.
 *
 * Returns how many were swept. Called opportunistically on open: cheap, and it
 * means no separate cron has to remember.
 */
export type ObservedDeadRun = { record_id: string; reason: string }

type RunningRow = {
  number: number
  record_id: string
  pid: number | null
  agent_pid: number | null
  agent: string
  started_at: string
  job: string
  worktree: string | null
  branch: string | null
  executor: 'external' | 'harness'
  session_last_seen: string | null
  session_id: string | null
  harness_wall_bound_ms: number | null
}

function deadRunReason(row: RunningRow): string {
  if (row.executor === 'harness')
    return 'harness owner session is not live or its wall bound elapsed'
  if (runLeaseState(row.record_id) === 'free') return `run lease ${row.number} is free`
  if (row.pid) return `pid ${row.pid} is not alive`
  return 'legacy run has no live pid'
}

type RunningDisposition =
  | 'alive'
  | 'dead'
  | 'abandoned-bootstrap'
  | 'setup-death'
  | 'recorded-cause'

function preservedFailureKindTurnId(setupDeathIds: Set<string>, lastTurnId: string): string | null {
  return setupDeathIds.has(lastTurnId) ? lastTurnId : null
}

function runningDisposition(database: Database, row: RunningRow, now: number): RunningDisposition {
  const leaseState = runLeaseState(row.record_id)
  const coordinatorPidAlive = Boolean(row.pid && pidAlive(row.pid))
  let disposition: RunningDisposition
  if (row.agent === '(pending)') {
    disposition = abandonedBootstrap({
      agent: row.agent,
      pid: row.pid,
      pidAlive: coordinatorPidAlive,
      leaseState,
      startedAt: row.started_at,
      now,
    })
      ? 'abandoned-bootstrap'
      : 'alive'
  } else if (row.executor === 'harness') {
    disposition = runAlive({
      status: 'running',
      lease: leaseState,
      pidAlive: coordinatorPidAlive,
      ...recordedRunLivenessFacts(
        row,
        now,
        SESSION_LIVE_MS,
        recordedOwnerProcess(database, row.session_id, now),
      ),
    })
      ? 'alive'
      : 'dead'
  } else if (
    coordinatorSetupDeath({
      agent: row.agent,
      agentPidPresent: row.agent_pid !== null,
      leaseState,
      pidAlive: coordinatorPidAlive,
    })
  ) {
    disposition = 'setup-death'
  } else {
    disposition = runAlive({
      status: 'running',
      lease: leaseState,
      pidAlive: coordinatorPidAlive,
    })
      ? 'alive'
      : 'dead'
  }
  if (disposition !== 'alive' && recordedCoordinatorCause(row.record_id)) return 'recorded-cause'
  return disposition
}

function coordinatorSetupDeathError(rows: RunningRow[], id: string): string {
  const recordId = rows.find((candidate) => candidate.record_id === id)!.record_id
  return coordinatorSetupError(recordId)
}

function setupDeathObservation(rows: RunningRow[], recordId: string): ObservedDeadRun {
  return {
    record_id: recordId,
    reason: coordinatorSetupDeathError(rows, recordId),
  }
}

type ReapedRunGroups = {
  dead: string[]
  abandonedBootstraps: string[]
  setupDeaths: string[]
  recordedCauseDeaths: string[]
}

function groupReapedRuns(database: Database, rows: RunningRow[], now: number): ReapedRunGroups {
  const groups: ReapedRunGroups = {
    dead: [],
    abandonedBootstraps: [],
    setupDeaths: [],
    recordedCauseDeaths: [],
  }
  const target: Record<Exclude<RunningDisposition, 'alive'>, keyof ReapedRunGroups> = {
    dead: 'dead',
    'abandoned-bootstrap': 'abandonedBootstraps',
    'setup-death': 'setupDeaths',
    'recorded-cause': 'recordedCauseDeaths',
  }
  for (const row of rows) {
    const disposition = runningDisposition(database, row, now)
    if (disposition !== 'alive') groups[target[disposition]].push(row.record_id)
  }
  return groups
}

function terminalizeHarnessFailures(
  database: Database,
  ids: string[],
  errorFor: (id: string) => string,
  localMachineId: string,
  finishedAt: string,
): void {
  if (!ids.length) return
  const update = database.query(
    `UPDATE run SET status='failed', failure_kind='harness', own_failure_kind='harness',
                    error=?, host_wait_since=NULL
      WHERE record_id=? AND status='running'`,
  )
  for (const id of ids) {
    const error = errorFor(id)
    writeTransaction(() => {
      if (update.run(error, id).changes !== 1) return
      const authority = runMutationAuthority(database, id)
      auditRunMutation(authority, 'reap', error, database)
      enqueueRunRecord(database, id, localMachineId, finishedAt)
    }, database)
  }
}

export function repairAskingTurns(
  database: Database,
  finishedAt: string,
  members?: ReadonlySet<string>,
): { supersededCount: number; repairedAbandoned: string[] } {
  const inScope = ({ recordId }: { recordId: string }) => !members || members.has(recordId)
  const superseded = supersededAskingTurnDecisions(database).filter(inScope)
  const overwrittenAbandons = overwrittenAbandonedAskingTurnDecisions(database).filter(inScope)
  if (!superseded.length && !overwrittenAbandons.length) {
    return { supersededCount: 0, repairedAbandoned: [] }
  }
  const repaired = writeTransaction(() => {
    return {
      supersededCount: reconcileSupersededAskingTurns(database, superseded, finishedAt),
      repairedAbandoned: reconcileOverwrittenAbandonedAskingTurns(
        database,
        overwrittenAbandons,
        finishedAt,
      ),
    }
  }, database)
  if (repaired.repairedAbandoned.length) {
    rollUpReapedRoots(database, repaired.repairedAbandoned, new Set(), machineId(), finishedAt)
  }
  return repaired
}

function finalizeReapedRuns(
  database: Database,
  ended: string[],
  setupDeaths: string[],
  localMachineId: string,
  finishedAt: string,
): void {
  if (!ended.length) return
  rollUpReapedRoots(database, ended, new Set(setupDeaths), localMachineId, finishedAt)
  for (const id of ended) teardownTerminalRunResources(database, id)
}

export function reapStale(
  d: Database,
  checkSharedGitConfig: (input: RecordedRunSharedGitConfigInput) => string | null,
): number | ObservedDeadRun[] {
  const now = Date.now()
  const rows = d
    .query(
      `SELECT r.number, r.record_id, r.pid, r.agent_pid, r.agent, r.started_at, r.job, r.worktree, r.branch,
              r.executor, r.session_id, r.harness_wall_bound_ms, seen.last_seen AS session_last_seen
         FROM run r LEFT JOIN session_seen seen ON seen.session_id=r.session_id
        WHERE r.status='running'`,
    )
    .all() as RunningRow[]

  const { dead, abandonedBootstraps, setupDeaths, recordedCauseDeaths } = groupReapedRuns(
    d,
    rows,
    now,
  )
  if (storeWritesRefused()) {
    const supersededAsking = supersededAskingTurnDecisions(d)
    const overwrittenAbandonedAsking = overwrittenAbandonedAskingTurnDecisions(d)
    return [
      ...supersededAsking.map((turn) => ({
        record_id: turn.recordId,
        reason: `superseded by run ${turn.supersededByNumber}`,
      })),
      ...overwrittenAbandonedAsking.map((decision) => ({
        record_id: decision.recordId,
        reason: 'architect abandon verdict was overwritten by a late terminal write',
      })),
      ...dead.map((id) => {
        const row = rows.find((candidate) => candidate.record_id === id)!
        return {
          record_id: id,
          reason: deadRunReason(row),
        }
      }),
      ...abandonedBootstraps.map((id) => ({
        record_id: id,
        reason: `pending coordinator was abandoned after ${PENDING_BOOTSTRAP_MS}ms`,
      })),
      ...setupDeaths.map((id) => setupDeathObservation(rows, id)),
      ...recordedCauseDeaths.map((id) => ({
        record_id: id,
        reason: recordedCoordinatorCause(id)!,
      })),
    ]
  }
  const ended = [...dead, ...abandonedBootstraps, ...setupDeaths, ...recordedCauseDeaths]
  const localMachineId = ended.length ? machineId() : ''
  const finishedAt = new Date(now).toISOString()
  if (abandonedBootstraps.length) {
    const update = d.query(
      `UPDATE run SET status='failed', failure_kind='harness', own_failure_kind='harness',
              host_wait_since=NULL,
              error=? WHERE record_id=? AND status='running'`,
    )
    for (const id of abandonedBootstraps) {
      const error = coordinatorSetupDeathError(rows, id)
      writeTransaction(() => {
        if (update.run(error, id).changes !== 1) return
        const authority = runMutationAuthority(d, id)
        auditRunMutation(authority, 'reap', error, d)
        enqueueRunRecord(d, id, localMachineId, finishedAt)
      }, d)
    }
  }
  terminalizeHarnessFailures(
    d,
    setupDeaths,
    (id) => coordinatorSetupDeathError(rows, id),
    localMachineId,
    finishedAt,
  )
  terminalizeHarnessFailures(
    d,
    recordedCauseDeaths,
    (id) => recordedCoordinatorCause(id)!,
    localMachineId,
    finishedAt,
  )
  if (dead.length) {
    // Stamped `interrupted`, which puts these under the same NOT_EVIDENCE rule as
    // an exit-143 kill instead of leaving routing a second concept to know about.
    //
    // A reaped row can ONLY be an external kill: run() holds its lease until
    // after its terminal write. Reaching here means that write could not run,
    // such as after SIGKILL or the parent's process group going down.
    //
    // Run 521 is the worked example. A delegation in this very session was killed
    // by the calling harness's command timeout and landed here - a fact about the
    // caller, charged until now to qwen36-goose.
    for (const id of dead) {
      const row = rows.find((candidate) => candidate.record_id === id)!
      reapDeadRun(d, row, checkSharedGitConfig, localMachineId, finishedAt)
    }
  }
  finalizeReapedRuns(d, ended, [...setupDeaths, ...recordedCauseDeaths], localMachineId, finishedAt)
  return dead.length + abandonedBootstraps.length + setupDeaths.length + recordedCauseDeaths.length
}

/**
 * How often one process repeats the question-side sweep. Wait, follow and hub
 * loops call it on every tick, and each sweep reads the whole question inbox
 * from the record; a stale chain's questions may close one interval late. A
 * failed sweep also waits the interval, so an unavailable record is not
 * retried on every tick.
 */
export const STALE_QUESTION_SWEEP_INTERVAL_MS = 5 * 60_000

const lastStaleQuestionSweep = new WeakMap<Database, number>()

/** Whether a sweep runs now: always unthrottled, else first in process or past the interval. */
export function staleQuestionSweepDue(
  lastSweptAt: number | undefined,
  now: number,
  throttled: boolean,
): boolean {
  if (!throttled || lastSweptAt === undefined) return true
  return now - lastSweptAt >= STALE_QUESTION_SWEEP_INTERVAL_MS
}

/**
 * Completes the question-side half of synchronous stale-run reaping. A polling
 * caller passes `throttled` so one process sweeps at most once per interval.
 */
export async function closeStaleChainQuestions(
  database: Database,
  options: { throttled?: boolean } = {},
): Promise<number> {
  const now = Date.now()
  if (!staleQuestionSweepDue(lastStaleQuestionSweep.get(database), now, options.throttled === true))
    return 0
  lastStaleQuestionSweep.set(database, now)
  const terminal = new Set(['ok', 'failed', 'stale', 'stopped'])
  // One unpaged read: the hosted inbox selects every unclosed question for each
  // page it serves, so paging here multiplied that scan by the page count.
  const terminalQuestions = (await inboxRunQuestions(database)).filter((question) =>
    terminal.has(String(question.root_status)),
  )
  const open = terminalQuestions.filter(
    (question) => question.answered_at === null && question.closed_at === null,
  )
  const closed = await closeQuestions(
    database,
    open.map((question) => String(question.record_id)),
    QUESTION_CLOSE_CHAIN_STALE,
  )
  for (const rootId of rootsWithPendingDelivery(database))
    await retireRunChainQuestionDeliveries(database, rootId, QUESTION_CLOSE_CHAIN_STALE)
  return closed
}

function reapDeadRun(
  d: Database,
  row: RunningRow,
  checkSharedGitConfig: (input: RecordedRunSharedGitConfigInput) => string | null,
  localMachineId: string,
  finishedAt: string,
): void {
  const id = row.record_id
  const vendorAlive = row.agent_pid && pidAlive(row.agent_pid)
  const surviving = vendorAlive ? `; vendor pid ${row.agent_pid} still alive` : ''
  const baseError = `abandoned: process gone, no terminal state recorded${surviving}`
  const reason = deadRunReason(row) + surviving
  const claimed = writeTransaction(() => {
    const update = d.query(
      `UPDATE run SET status='stale', failure_kind='interrupted', own_failure_kind='interrupted',
                      error=?, host_wait_since=NULL
        WHERE record_id=? AND status='running'`,
    )
    if (update.run(baseError, id).changes !== 1) return false
    const authority = runMutationAuthority(d, id)
    auditRunMutation(authority, 'reap', reason, d)
    enqueueRunRecord(d, id, localMachineId, finishedAt)
    return true
  }, d)
  if (!claimed) return
  const sharerCount =
    !vendorAlive && row.worktree
      ? liveWorktreeSharers(d, { record_id: id, worktree: row.worktree }).length
      : 0
  const skipReason = sharedGitConfigCheckSkipReason({
    vendorPid: row.agent_pid,
    vendorAlive: Boolean(vendorAlive),
    worktree: row.worktree,
    sharerCount,
  })
  if (skipReason) {
    recordRunSharedGitConfigHeader(d, id, skipReason, localMachineId, finishedAt)
    return
  }
  // The check spawns git, so it runs after the claim commits rather than holding the write lock.
  const header = checkSharedGitConfig({
    runId: id,
    job: row.job,
    worktree: row.worktree,
    branch: row.branch,
  })
  if (!header) return
  recordRunSharedGitConfigHeader(d, id, header, localMachineId, finishedAt)
}
