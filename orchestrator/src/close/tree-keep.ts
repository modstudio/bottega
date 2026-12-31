// concern: tree keep policy and observation
/** Decides whether recorded users of a tree require automatic close-out to keep it. */

import type { Database } from 'bun:sqlite'
import { existsSync, realpathSync } from 'node:fs'
import { classifyMintedBranch } from '../branch/branches.ts'
import { db, liveRuns } from '../database/db.ts'
import { hookTreeHoldDecision } from '../hook-tree/hook-tree.ts'
import { observeIssueLease } from '../issue/issue-lease.ts'
import { filedIssueLoopRun } from '../issue/issue-queue.ts'
import { landingTreeHoldDecision } from '../landing-tree/landing-tree.ts'
import { holdersForNamers } from '../lifecycle/run-tree-namers.ts'
import { worktreePathSpellings } from '../resources/resource-ownership.ts'
import { TERMINAL_RUN_STATUS_SET } from '../run/run-status.ts'
import { HOOK_TREE_JOB, LANDING_TREE_JOB } from '../run/synthetic-lifecycle-job.ts'
import { workflowCursorReference } from '../workflow/workflow-cursor-format.ts'
import type { OpenCursorWorktree } from '../workflow/workflow-cursor-worktrees.ts'
import { worktreeDirty } from '../worktree/worktree-attribution.ts'
import type { CloseOutTreeHold, LandingOrHookTreeHold } from './close-out-report.ts'
import {
  type CloseOutIntent,
  closeOutIntentAuthority,
  decideTreeKeep,
  heldTreeText,
  type TreeKeepDecision,
  type TreeNamer,
} from './tree-keep-decision.ts'

function realTreePath(path: string): string | null {
  if (!existsSync(path)) return null
  try {
    return realpathSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

function issueLeaseNamers(
  database: Database,
  path: string,
  releaseOwnIssueLease: boolean,
): TreeNamer[] {
  const paths = worktreePathSpellings(database, path)
  if (paths.length === 0) return []
  const rows = database
    .query<{ id: string; job: string; label: string | null }, string[]>(
      `SELECT record_id AS id, job, label FROM run
       WHERE COALESCE(parent_run_record_id, record_id) IN (
         SELECT COALESCE(parent_run_record_id, record_id) FROM run
         WHERE worktree IN (${paths.map(() => '?').join(',')})
       ) ORDER BY number`,
    )
    .all(...paths)
  const keys = new Set(rows.flatMap((row) => filedIssueLoopRun(row)?.issueKey ?? []))
  return [...keys].flatMap((key) => {
    const lease = observeIssueLease(key)
    if (!lease || (releaseOwnIssueLease && lease.pid === process.pid)) return []
    return [{ kind: 'issue-lease', key, process: lease.process }]
  })
}

export function issueLeaseTreeHold(path: string, database: Database = db()): string | null {
  const namers = issueLeaseNamers(database, path, false)
  return namers.length ? heldTreeText(namers) : null
}

/** The open cursors, other live runs and coordinator leases that name the tree at this path. */
export function treeKeepNamers(
  path: string,
  excludedConversationRootId: string | null,
  cursorWorktrees: OpenCursorWorktree[],
  database: Database = db(),
  releaseOwnIssueLease = false,
): TreeNamer[] {
  const canonical = realTreePath(path)
  if (!canonical) return []
  const namers: TreeNamer[] = []
  for (const cursor of cursorWorktrees) {
    if (realTreePath(cursor.worktree) !== canonical) continue
    namers.push({
      kind: 'cursor',
      number: cursor.number,
      workflow: cursor.workflow,
      project: cursor.project,
      reference: workflowCursorReference(cursor.number, cursor.project).cli,
      ...(cursor.flow ? { flow: true as const } : {}),
    })
  }
  for (const run of liveRuns(database)) {
    if (run.rootRecordId === excludedConversationRootId || !run.worktree) continue
    if (realTreePath(run.worktree) !== canonical) continue
    namers.push({ kind: 'live-run', recordId: run.recordId })
  }
  return [...namers, ...issueLeaseNamers(database, path, releaseOwnIssueLease)]
}

export function terminalRunAt(path: string): { recordId: string; job: string } | null {
  const spellings = worktreePathSpellings(db(), path)
  if (spellings.length === 0) return null
  const rows = db()
    .query(
      `SELECT owner.record_id recordId,owner.job,owner.status status FROM run owner
       JOIN run root ON root.record_id=COALESCE(owner.parent_run_record_id,owner.record_id)
       WHERE owner.worktree IN (${spellings.map(() => '?').join(',')}) ORDER BY owner.number DESC`,
    )
    .all(...spellings) as { recordId: string; job: string; status: string }[]
  return rows.find(({ status }) => TERMINAL_RUN_STATUS_SET.has(status)) ?? null
}

export function treeHolders(
  path: string,
  excludedRoot: string | null,
  cursors: OpenCursorWorktree[],
  releaseOwnIssueLease = false,
) {
  return holdersForNamers(
    treeKeepNamers(path, excludedRoot, cursors, db(), releaseOwnIssueLease),
    null,
  )
}

/**
 * Why an open cursor or any live run keeps the tree a run owns, or null when none names it.
 * Tree open and tree remove ask this of a terminal owner; close-out gives the same text for a
 * hold, so one holder decision answers all three verbs.
 */
export function ownedTreeKeepText(
  path: string,
  ownerRecordId: string,
  cursorWorktrees: OpenCursorWorktree[],
  database: Database = db(),
): string | null {
  const rootId = (
    database
      .query('SELECT COALESCE(parent_run_record_id,record_id) root FROM run WHERE record_id=?')
      .get(ownerRecordId) as { root: string }
  ).root
  const namers = treeKeepNamers(path, null, cursorWorktrees, database)
  return namers.length === 0 ? null : heldTreeText(namers, rootId)
}

/** Canonical paths held by an open cursor, a live run or an issue lease for one project. */
export function namedProjectTreePaths(
  project: string,
  cursorWorktrees: OpenCursorWorktree[],
  database: Database = db(),
): Set<string> {
  const candidates = new Set<string>()
  for (const cursor of cursorWorktrees) {
    if (cursor.project === project) candidates.add(cursor.worktree)
  }
  for (const run of liveRuns(database)) {
    if (run.project === project && run.worktree) candidates.add(run.worktree)
  }
  const issueTrees = database
    .query<{ worktree: string }, [string]>(
      `SELECT DISTINCT run.worktree FROM run
       LEFT JOIN project ON project.record_id=run.project_record_id
       WHERE COALESCE(project.name, run.repo)=? AND run.worktree IS NOT NULL`,
    )
    .all(project)
  for (const { worktree } of issueTrees) {
    if (issueLeaseNamers(database, worktree, false).length) candidates.add(worktree)
  }
  const named = new Set<string>()
  for (const path of candidates) {
    const canonical = realTreePath(path)
    if (canonical) named.add(canonical)
  }
  return named
}

function landedNamingFact(
  rootId: string,
  database: Database,
): { landed: boolean | null; failure: string | null } {
  const row = database.query('SELECT repo,branch FROM run WHERE record_id=?').get(rootId) as {
    repo: string | null
    branch: string | null
  } | null
  if (!row?.repo || !row.branch)
    return { landed: null, failure: 'project or branch is no longer recorded' }
  const state = classifyMintedBranch(row.repo, row.branch)
  if (state.state === 'landed') return { landed: true, failure: null }
  if (state.state === 'unknown')
    return { landed: null, failure: state.error ?? 'landing status is unknown' }
  return { landed: false, failure: `branch ${row.branch} is ${state.state}` }
}

export function landingOrHookTreeHold(
  rootId: string,
  database: Database = db(),
): LandingOrHookTreeHold {
  const rows = database
    .query(
      `SELECT job,repo,worktree,branch FROM run
       WHERE record_id=? OR parent_run_record_id=? ORDER BY number`,
    )
    .all(rootId, rootId) as {
    job: string
    repo: string | null
    worktree: string | null
    branch: string | null
  }[]
  const treeExists = rows.some((row) => row.worktree !== null && existsSync(row.worktree))
  const hook = rows.some((row) => row.job === HOOK_TREE_JOB) ? HOOK_TREE_JOB : ''
  const landingRows = rows.filter((row) => row.job === LANDING_TREE_JOB)
  return landingTreeHoldDecision(
    {
      job: landingRows[0]?.job ?? '',
      repo: landingRows[0]?.repo ?? null,
      treeExists,
      branch: landingRows[0]?.branch ?? null,
      runId: rootId,
    },
    landingRows
      .filter((row) => row.worktree && existsSync(row.worktree))
      .every((row) => !worktreeDirty(row.worktree!).dirty),
    hookTreeHoldDecision({ job: hook, treeExists }),
  )
}

export function closeOutKeepTreeDecision(
  rootId: string,
  treePath: string | null,
  intent: CloseOutIntent,
  cursorWorktrees: OpenCursorWorktree[],
  database: Database = db(),
  releaseOwnIssueLease = false,
): { hold: CloseOutTreeHold; naming: TreeKeepDecision } {
  const namers = treePath
    ? treeKeepNamers(treePath, rootId, cursorWorktrees, database, releaseOwnIssueLease)
    : []
  const landedFact =
    intent === 'landed' && namers.length > 0
      ? landedNamingFact(rootId, database)
      : { landed: null, failure: null }
  const naming = decideTreeKeep({ intent, namers, landed: landedFact.landed })
  if (naming.action === 'hold') {
    return {
      hold: {
        held: true,
        reason: heldTreeText(
          naming.namers,
          rootId,
          intent === 'landed' && landedFact.failure
            ? ` and landing could not be established: ${landedFact.failure}`
            : '',
        ),
      },
      naming,
    }
  }
  if (closeOutIntentAuthority(intent).namedTree !== 'hold') return { hold: { held: false }, naming }
  if (intent === 'sweep') {
    const landing = database
      .query(
        'SELECT 1 present FROM run WHERE (record_id=? OR parent_run_record_id=?) AND job=? LIMIT 1',
      )
      .get(rootId, rootId, LANDING_TREE_JOB)
    if (landing) return { hold: { held: false }, naming }
  }
  return { hold: landingOrHookTreeHold(rootId, database), naming }
}
