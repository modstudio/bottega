// concern: close-out in-flight annotation
/** Gathers holder, cursor, and open-PR facts so a held close-out report can carry in-flight work. */

import { existsSync } from 'node:fs'
import {
  type GitHubTokenEnvironment,
  githubTokenEnvironmentForRepository,
} from '../config/github-token.ts'
import { db } from '../database/db.ts'
import { gitResult } from '../git/git-environment.ts'
import { isReadOnlyRepositoryJob } from '../jobs/jobs.ts'
import {
  type HeldTreeHoldKind,
  type HeldTreeOpenPr,
  heldTreeInFlight,
  heldTreeLiveHolderInFlight,
  pullRequestLookupNeeded,
} from '../landing-tree/landing-tree.ts'
import { projectByName } from '../project/projects.ts'
import { openShipTaskFlowsForBranch, type ShipTaskFlow } from '../workflow/current-flow.ts'
import {
  annotateHeldTreeDetail,
  type CloseOutReportResult,
  hasHeldInFlightAnnotation,
} from './close-out-report.ts'

const OPEN_PR_TIMEOUT_MS = 3000

type RunLandingFacts = {
  number: number
  job: string
  repo: string | null
  branch: string | null
  sessionId: string | null
}

function lookupRun(runId: string): RunLandingFacts | null {
  const row = db()
    .query('SELECT number,job,repo,branch,session_id FROM run WHERE record_id=?')
    .get(runId) as {
    number: number
    job: string
    repo: string | null
    branch: string | null
    session_id: string | null
  } | null
  if (!row) return null
  return {
    number: row.number,
    job: row.job,
    repo: row.repo,
    branch: row.branch,
    sessionId: row.session_id,
  }
}

function cursorArg(args: string, key: 'branch' | 'worktree'): string | null {
  try {
    const value = JSON.parse(args) as Record<string, unknown>
    return typeof value[key] === 'string' ? value[key] : null
  } catch {
    return null
  }
}

async function lookupShipTaskCursor(
  sessionId: string,
  project: string,
  branch: string,
  treePath: string,
): Promise<ShipTaskFlow | null> {
  const rows = await openShipTaskFlowsForBranch(db(), sessionId, project, branch)
  return rows.find((row) => row.listed_flow || cursorArg(row.args, 'worktree') === treePath) ?? null
}

function parseOpenPr(stdout: string): HeldTreeOpenPr | null {
  const rows = JSON.parse(stdout || '[]') as unknown
  if (!Array.isArray(rows) || !rows[0] || typeof rows[0] !== 'object') return null
  const { number, headRefOid } = rows[0] as { number?: unknown; headRefOid?: unknown }
  if (typeof number !== 'number' || number <= 0) return null
  return {
    ref: `#${number}`,
    headOid: typeof headRefOid === 'string' && headRefOid ? headRefOid : null,
  }
}

export function lookupOpenPr(
  cwd: string,
  branch: string,
  timeoutMs = OPEN_PR_TIMEOUT_MS,
  githubEnvironment: GitHubTokenEnvironment = {},
): HeldTreeOpenPr | null {
  if (!branch || !cwd || !existsSync(cwd) || timeoutMs <= 0) return null
  try {
    const result = Bun.spawnSync(
      [
        'gh',
        'pr',
        'list',
        '--head',
        branch,
        '--state',
        'open',
        '--json',
        'number,headRefOid',
        '--limit',
        '1',
      ],
      {
        cwd,
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: Math.min(OPEN_PR_TIMEOUT_MS, timeoutMs),
        env: { ...process.env, ...githubEnvironment },
      },
    )
    return result.exitCode === 0 ? parseOpenPr(result.stdout.toString()) : null
  } catch {
    return null
  }
}

/**
 * Whether the tree holds no uncommitted tracked or untracked work.
 *
 * Uncommitted work is git status's own stdout. A warning on stderr with a clean exit is not work,
 * and a failed status leaves cleanliness unestablished, which keeps the hold blocking.
 */
function treeIsClean(treePath: string): boolean {
  const status = gitResult(['status', '--porcelain', '--untracked-files=all'], treePath)
  return status.ok && status.stdout.trim() === ''
}

/** The tree's HEAD commit, or null when it cannot be read. */
function treeHead(treePath: string): string | null {
  const head = gitResult(['rev-parse', 'HEAD'], treePath)
  const value = head.stdout.trim()
  return head.ok && value ? value : null
}

/**
 * The cursor row's own facts.
 *
 * Only a running or awaiting-ruling row is looked up at all, so the row that arrives claims this
 * tree rather than proving its session alive.
 */
export function cursorFacts(row: ShipTaskFlow | null) {
  if (!row) return null
  return {
    id: row.id,
    ...(row.listed_flow ? { flow: true as const, listed_flow: row.listed_flow } : {}),
    workflow: row.workflow_slug,
    step: row.step_slug,
    claimed: true,
    project: row.project,
    branch: cursorArg(row.args, 'branch'),
    worktree: cursorArg(row.args, 'worktree'),
  }
}

async function lookupCursor(run: RunLandingFacts, treePath: string): Promise<ShipTaskFlow | null> {
  if (!run.sessionId || !run.repo || !run.branch) return null
  return lookupShipTaskCursor(run.sessionId, run.repo, run.branch, treePath)
}

async function inFlightForHold(
  worktree: string,
  run: RunLandingFacts,
  hold: HeldTreeHoldKind,
  liveHolder: { number: number; job: string } | null,
) {
  const holderInFlight = heldTreeLiveHolderInFlight({
    hold,
    readerClone: isReadOnlyRepositoryJob(run.job),
    liveHolder,
  })
  if (holderInFlight) return holderInFlight
  if (hold === 'close-out-lease') return null
  const base = {
    treePath: worktree,
    project: run.repo,
    branch: run.branch,
    cursor: cursorFacts(await lookupCursor(run, worktree)),
    hold,
  }
  // Cleanliness is measured once here and reused below: `pullRequestLookupNeeded` says whether a
  // pull request can change this hold's verdict, and the same measurement is the uniqueness fact.
  const treeClean = treeIsClean(worktree)
  // A landing-progress hold is in flight already, so only the ref the line prints is at stake, and
  // a cursor that matched this tree supplies it without a pull-request lookup.
  if (hold === 'landing-progress') {
    const matched = heldTreeInFlight({ ...base, openPr: null, treeClean, treeHead: null })
    if (matched) return matched
  }
  // A hold whose verdict the pull request cannot change annotates only from a cursor already
  // matched to this tree: the lookup is skipped rather than made and discarded.
  if (!pullRequestLookupNeeded(hold, treeClean)) {
    return heldTreeInFlight({ ...base, openPr: null, treeClean, treeHead: null })
  }
  const project = run.repo && existsSync(worktree) ? projectByName(run.repo) : null
  let githubEnvironment: GitHubTokenEnvironment = {}
  if (project) {
    try {
      githubEnvironment = await githubTokenEnvironmentForRepository(worktree, project)
    } catch {
      // Close-out annotation is best-effort and must retain held-tree facts when credentials fail.
    }
  }
  const openPr = run.branch
    ? lookupOpenPr(worktree, run.branch, undefined, githubEnvironment)
    : null
  const compareHead = hold !== 'landing-progress' && treeClean && Boolean(openPr?.headOid)
  return heldTreeInFlight({
    ...base,
    openPr,
    treeClean: compareHead ? treeClean : false,
    treeHead: compareHead ? treeHead(worktree) : null,
  })
}

export async function annotateHeldLandingInFlight(
  result: CloseOutReportResult,
): Promise<CloseOutReportResult> {
  if ((result.reportOutcome ?? result.outcome) !== 'held' || !result.worktree) return result
  if (hasHeldInFlightAnnotation(result)) return result
  const run = lookupRun(result.runId)
  if (!run) return result
  const holder =
    result.leaseHolder ??
    (result.hold === 'close-out-lease' ? { number: run.number, job: run.job } : null)
  const inFlight = await inFlightForHold(result.worktree, run, result.hold ?? 'other', holder)
  const detail = annotateHeldTreeDetail(result.detail, inFlight)
  return {
    ...result,
    detail,
    inFlightRef: inFlight?.ref ?? null,
    suppressBlock: inFlight?.suppressBlock ?? false,
  }
}
