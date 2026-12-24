import { startBounded } from '../../../shared/bounded-process.ts'
import { conformingTaskComment } from '../../../shared/write-shape.ts'
// concern: filed-issue dispatch
/** Claims and bounds filed-issue coordinator passes. Does not diagnose or fix issues. */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { bottegaEntryArgv } from '../../../shared/self-spawn.ts'
import { LIVE_TASK_STATUS_CATEGORIES } from '../../../shared/tracker-status-category.ts'
import { db } from '../database/db.ts'
import { UNSCORED_WHERE } from '../evidence/pending-score-sql.ts'
import { type KernelLease, projectGitCommonDir, tryKernelLease } from '../project/project-lock.ts'
import { projectByName } from '../project/projects.ts'
import { TERMINAL_RUN_STATUS_SQL } from '../run/run-status.ts'
import {
  type ProjectTaskListReader,
  readLiveProjectTasks,
  readProjectTaskList,
} from '../workflow/project-task-list.ts'
import { taskReader } from '../workflow/task-read-port.ts'
import { worktreeDirty } from '../worktree/worktree-attribution.ts'
import { workIssue } from './issue.ts'
import { parseFiledIssue } from './issue-file.ts'
import {
  eligibleFiledIssueTasks,
  type FiledIssueLoopRun,
  type FiledIssueTaskRow,
  filedIssueLoopRun,
  filedIssueQueueStop,
  MAX_HELD_ISSUE_TREES,
  MAX_ISSUES_PER_PASS,
} from './issue-queue.ts'
import { filedIssueQueueFailureAction } from './issue-queue-failure.ts'
import {
  filedReportAttachRemedy,
  hasFiledReportDocument,
  withFiledReport,
} from './issue-report-document.ts'

type HeldIssueTree = { runId: string; path: string; why: string }

function issueLeaseDirectory(): string {
  const platform = projectByName(PLATFORM_SLUG)
  if (!platform) throw new Error(`unknown platform project "${PLATFORM_SLUG}"`)
  return join(projectGitCommonDir(platform.path), 'orch-issue-leases')
}

function leasePath(key: string): string {
  if (!/^[A-Z][A-Z0-9]*-[0-9]+$/.test(key)) throw new Error(`invalid task key ${key}`)
  return join(issueLeaseDirectory(), `${key}.lock`)
}

function liveLease(key: string): boolean {
  const path = leasePath(key)
  if (!existsSync(path)) return false
  const lease = tryKernelLease(path)
  if (!lease) return true
  lease.release()
  return false
}

function leaseHolder(key: string): string {
  try {
    const holder = JSON.parse(readFileSync(leasePath(key), 'utf8')) as { pid?: unknown }
    return typeof holder.pid === 'number' ? `pid ${holder.pid}` : 'an unknown process'
  } catch {
    return 'an unknown process'
  }
}

function acquireIssueLease(key: string): KernelLease | null {
  const path = leasePath(key)
  mkdirSync(issueLeaseDirectory(), { recursive: true })
  const lease = tryKernelLease(path, true)
  if (lease)
    writeFileSync(
      path,
      `${JSON.stringify({ pid: process.pid, since: new Date().toISOString() })}\n`,
    )
  return lease
}

async function hub(args: string[]): Promise<string> {
  const child = await startBounded([...bottegaEntryArgv(PLATFORM_SLUG), ...args], {
    budget: 'self-cli',
    env: { ...process.env },
  })
  const { stdout, stderr, exitCode } = child
  if (exitCode !== 0)
    throw new Error(stderr.trim() || stdout.trim() || `${PLATFORM_SLUG} exited ${exitCode}`)
  return stdout.trim()
}

async function task(
  key: string,
): Promise<{ task: FiledIssueTaskRow; comments?: { body?: unknown }[]; report: string | null }> {
  return await withFiledReport(
    await taskReader().show(key, { project: PLATFORM_SLUG }),
    PLATFORM_SLUG,
  )
}

/** Candidate rows with their report documents; a settled task is never a candidate, so none is read. */
async function withRowReports(rows: FiledIssueTaskRow[]): Promise<FiledIssueTaskRow[]> {
  return Promise.all(
    rows.map(async (row) =>
      (LIVE_TASK_STATUS_CATEGORIES as readonly string[]).includes(row.status_category ?? '')
        ? { ...row, report: (await withFiledReport({ task: row }, PLATFORM_SLUG)).report }
        : row,
    ),
  )
}

/** Explicit retries may reclaim handed-back issues; the queue never does. */
export function filedIssueClaimable(statusCategory: string | null, queueMode: boolean): boolean {
  return (
    statusCategory === 'open' ||
    statusCategory === 'active' ||
    (!queueMode && statusCategory === 'review')
  )
}

function claimable(
  shown: { task: FiledIssueTaskRow; comments?: { body?: unknown }[] },
  queueMode: boolean,
): boolean {
  const issue = parseFiledIssue(shown)
  if (queueMode && issue.kind !== 'defect') return false
  return filedIssueClaimable(shown.task.status_category, queueMode)
}

type ClaimResult = { claimed: boolean; failed: boolean }

async function claimAndWork(key: string, queueMode: boolean): Promise<ClaimResult> {
  const lease = acquireIssueLease(key)
  if (!lease) {
    if (queueMode) return { claimed: false, failed: false }
    throw new Error(
      `${key} is claimed by ${leaseHolder(key)}; check it with ps -p <pid> and retry after that process exits`,
    )
  }
  let claimed = false
  try {
    const shown = await task(key)
    if (!claimable(shown, queueMode)) {
      if (queueMode) return { claimed: false, failed: false }
      throw new Error(
        `${key} is not claimable: expected an explicit filed issue in open, active, or review state, or a queued issue in open or stale active state`,
      )
    }
    await hub(['task', 'set', key, '--project', PLATFORM_SLUG, '--status', 'active'])
    claimed = true
    try {
      await workIssue(key)
      await hub(['task', 'set', key, '--project', PLATFORM_SLUG, '--status', 'review'])
      console.log(`${key} -> review`)
    } catch (cause) {
      try {
        await hub([
          'task',
          'comment',
          key,
          conformingTaskComment(
            'Coordinator pass ended with error:',
            String((cause as Error)?.message ?? cause),
          ),
          '--project',
          PLATFORM_SLUG,
        ])
      } catch (recordCause) {
        console.error(
          `${key}: could not record the coordinator failure; task remains active: ${String((recordCause as Error)?.message ?? recordCause)}`,
        )
        throw recordCause
      }
      try {
        await hub(['task', 'set', key, '--project', PLATFORM_SLUG, '--status', 'review'])
      } catch (statusCause) {
        console.error(
          `${key}: could not move active issue to review: ${String((statusCause as Error)?.message ?? statusCause)}`,
        )
        throw statusCause
      }
      console.log(`${key} -> review (coordinator failed)`)
      if (
        filedIssueQueueFailureAction({
          queueMode,
          failureRecorded: true,
          movedToReview: true,
        }) === 'continue'
      )
        return { claimed: true, failed: true }
      throw cause
    }
    return { claimed: true, failed: false }
  } finally {
    lease.release()
    if (!claimed && !queueMode) console.error(`${key}: claim was not taken`)
  }
}

function heldIssueTrees(): HeldIssueTree[] {
  const rows = db()
    .query(
      `SELECT record_id, worktree, keep_tree, keep_tree_reason, status FROM run
       WHERE job IN ('diagnose','issue-worker') AND worktree IS NOT NULL
         AND status IN ${TERMINAL_RUN_STATUS_SQL} ORDER BY number`,
    )
    .all() as {
    record_id: string
    worktree: string
    keep_tree: number
    keep_tree_reason: string | null
    status: string
  }[]
  const seen = new Set<string>()
  return rows.flatMap((row) => {
    if (seen.has(row.worktree) || !existsSync(row.worktree)) return []
    seen.add(row.worktree)
    const dirty = worktreeDirty(row.worktree)
    const why = row.keep_tree
      ? (row.keep_tree_reason ?? 'explicitly retained')
      : dirty.dirty
        ? dirty.detail
        : `terminal ${row.status} ${row.record_id} tree remains on disk`
    return [{ runId: row.record_id, path: row.worktree, why }]
  })
}

function printHeldStop(trees: HeldIssueTree[]): void {
  for (const tree of trees)
    console.log(`held issue tree: run ${tree.runId} ${tree.path} — ${tree.why}`)
  console.log(`stopped: ${MAX_HELD_ISSUE_TREES} held issue trees are already on disk`)
}

export async function dispatchFiledIssues(key?: string): Promise<boolean> {
  if (key) {
    await claimAndWork(key.toUpperCase(), false)
    return false
  }
  const rows = await readProjectTaskList(PLATFORM_SLUG)
  const candidates = eligibleFiledIssueTasks(
    await withRowReports(
      rows.map((row) => ({
        key: row.key,
        title: row.title ?? null,
        body: row.body ?? null,
        status_category: row.status_category ?? null,
        opened_at: row.opened_at ?? null,
      })),
    ),
    liveLease,
  )
  const dispatched = new Set<string>()
  let taken = 0
  let failed = false
  for (const candidate of candidates) {
    const trees = heldIssueTrees()
    const stop = filedIssueQueueStop(taken, trees.length)
    if (stop === 'held-tree-limit') {
      printHeldStop(trees)
      return failed
    }
    if (stop === 'issue-limit') {
      console.log(`stopped: reached the ${MAX_ISSUES_PER_PASS}-issue pass limit`)
      return failed
    }
    if (dispatched.has(candidate.key)) continue
    dispatched.add(candidate.key)
    const result = await claimAndWork(candidate.key, true)
    if (result.claimed) taken++
    if (result.failed) failed = true
  }
  if (taken >= MAX_ISSUES_PER_PASS)
    console.log(`stopped: reached the ${MAX_ISSUES_PER_PASS}-issue pass limit`)
  return failed
}

type ListedIssue = { key: string; title: string | null }

export type FiledIssueQueueState = {
  waiting: ListedIssue[]
  unworked: ListedIssue[]
  /** Marked filed issues with no report document: never dispatched until it is attached. */
  unattached: Array<ListedIssue & { remedy: string }>
  blocked: null | { held: HeldIssueTree[]; limit: number }
  unscored: FiledIssueLoopRun[]
}

export function filedIssueStateForProject(
  state: FiledIssueQueueState,
  project: string | null,
): FiledIssueQueueState {
  return project === PLATFORM_SLUG
    ? state
    : { waiting: [], unworked: [], unattached: [], blocked: null, unscored: [] }
}

export function unscoredFiledIssueLoopRuns(): FiledIssueLoopRun[] {
  const rows = db()
    .query(
      `SELECT r.record_id, r.job, r.label
       FROM run r LEFT JOIN score s ON s.run_record_id = r.record_id
       WHERE r.job IN ('diagnose','issue-worker','review-lens')
         AND r.session_id IS NULL
         AND ${UNSCORED_WHERE}
       ORDER BY r.number`,
    )
    .all() as { record_id: string; job: string; label: string | null }[]
  return rows.flatMap((row) => {
    const found = filedIssueLoopRun({ id: row.record_id, job: row.job, label: row.label })
    return found ? [found] : []
  })
}

export async function filedIssueQueueState(
  project: string | null | undefined = undefined,
  reader: ProjectTaskListReader = readProjectTaskList,
): Promise<FiledIssueQueueState> {
  const rows = await readLiveProjectTasks(reader, PLATFORM_SLUG)
  const listedRows: FiledIssueTaskRow[] = [
    ...new Map(rows.map((task) => [`${task.project}\0${task.key}`, task])).values(),
  ].map((task) => ({
    key: task.key,
    title: task.title ?? null,
    body: task.body ?? null,
    status_category: task.status_category ?? null,
    opened_at: task.opened_at ?? null,
  }))
  const filedRows = await withRowReports(listedRows)
  const waiting = filedRows.flatMap((task) => {
    try {
      return task.status_category === 'review' &&
        parseFiledIssue({ task, report: task.report }).kind === 'defect'
        ? [{ key: task.key, title: task.title }]
        : []
    } catch {
      return []
    }
  })
  const unworked = eligibleFiledIssueTasks(filedRows, liveLease).map(({ key, title }) => ({
    key,
    title,
  }))
  const unattached = filedRows
    .filter((task) => hasFiledReportDocument(task.body) && typeof task.report !== 'string')
    .map(({ key, title }) => ({ key, title, remedy: filedReportAttachRemedy(key, PLATFORM_SLUG) }))
  const held = heldIssueTrees()
  const state = {
    waiting,
    unworked,
    unattached,
    blocked: held.length >= MAX_HELD_ISSUE_TREES ? { held, limit: MAX_HELD_ISSUE_TREES } : null,
    unscored: unscoredFiledIssueLoopRuns(),
  }
  return project === undefined ? state : filedIssueStateForProject(state, project)
}
