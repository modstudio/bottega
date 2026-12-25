// concern: run residue observation
/** Reads reader replies before teardown, observes their paths afterwards, and records residue. */

import type { Database } from 'bun:sqlite'
import { readFileSync, statSync } from 'node:fs'
import { resolveStateRoot } from '../../../shared/state-directory.ts'
import { runScratchReplyPath } from '../artifact-paths.ts'
import { resolveRunsDirectory } from '../database/database-location.ts'
import { isReaderJob } from '../jobs/jobs.ts'
import { runOwnedPaths } from '../run-owned-paths.ts'
import { type RunResidue, residueOutsideRoots } from './run-residue.ts'

type ResidueCandidate = {
  runId: string
  paths: string[]
  roots: Parameters<typeof residueOutsideRoots>[2]
}

function replyText(
  row: { record_id: string; output_path: string | null },
  runsDir: string,
): string | null {
  const path = row.output_path ?? runScratchReplyPath(row.record_id, runsDir)
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}

function filesWritten(text: string): string[] | null {
  try {
    const reply = JSON.parse(text) as { files_written?: unknown }
    return Array.isArray(reply.files_written) &&
      reply.files_written.every((path): path is string => typeof path === 'string')
      ? reply.files_written
      : null
  } catch {
    return null
  }
}

/** Snapshot files_written and its roots while teardown paths still exist in the run row. */
export function prepareRunResidue(
  database: Database,
  rootId: string,
  env: NodeJS.ProcessEnv = process.env,
): ResidueCandidate[] {
  const runsDir = resolveRunsDirectory(env)
  const stateDirectory = resolveStateRoot(env)
  const runtimeDir = runOwnedPaths(rootId, rootId, runsDir).runtimeDir
  const rows = database
    .query(
      `SELECT record_id,job,output_path,worktree FROM run
       WHERE record_id=? OR parent_run_record_id=? ORDER BY number`,
    )
    .all(rootId, rootId) as {
    record_id: string
    job: string
    output_path: string | null
    worktree: string | null
  }[]
  return rows.flatMap((row) => {
    if (!isReaderJob(row.job)) return []
    const text = replyText(row, runsDir)
    if (!text) return []
    const paths = filesWritten(text)
    if (!paths) return []
    return [
      {
        runId: row.record_id,
        paths,
        roots: {
          tree: row.worktree,
          scratch: runOwnedPaths(row.record_id, rootId, runsDir).scratchDir,
          runtimeDir,
          stateDirectory,
        },
      },
    ]
  })
}

/** Observe and persist residue in the caller's close-out transaction without removing a path. */
export function recordRunResidue(
  database: Database,
  candidates: readonly ResidueCandidate[],
): RunResidue[] {
  const all: RunResidue[] = []
  const update = database.query('UPDATE run SET outside_worktree_writes=? WHERE record_id=?')
  for (const candidate of candidates) {
    const residue = residueOutsideRoots(
      candidate.paths,
      (path) => {
        statSync(path)
        return true
      },
      candidate.roots,
    )
    update.run(JSON.stringify(residue), candidate.runId)
    all.push(...residue)
  }
  return all
}
