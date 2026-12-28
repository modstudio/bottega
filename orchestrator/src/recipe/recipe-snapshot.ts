// concern: recorded recipe snapshot reads
/** Reads the recipe captured for a run's tree. */
import { db } from '../database/db.ts'
import { worktreeNameRunId } from '../worktree/worktree-attribution.ts'
import type { RecipeSnapshot } from './tracked-recipe-types.ts'

export function readSnapshot(runId: string): {
  snapshot: RecipeSnapshot | null
  key: string | null
  seed: string | null
  rootRunId: string
  projectName: string | null
} {
  const row = db()
    .query(
      `SELECT r.record_id root_run_record_id,r.recipe_snapshot snapshot,r.launch_key key,r.launch_seed seed,
              p.name project_name
       FROM run r LEFT JOIN project p ON p.record_id=r.project_record_id
       WHERE r.record_id=(SELECT COALESCE(parent_run_record_id,record_id) FROM run WHERE record_id=?)`,
    )
    .get(runId) as {
    root_run_record_id: string
    snapshot: string | null
    key: string | null
    seed: string | null
    project_name: string | null
  } | null
  return {
    snapshot: row?.snapshot ? (JSON.parse(row.snapshot) as RecipeSnapshot) : null,
    key: row?.key ?? null,
    seed: row?.seed ?? null,
    rootRunId: row?.root_run_record_id ?? runId,
    projectName: row?.project_name ?? null,
  }
}

export function recordedWriterProvisions(runId: string) {
  return readSnapshot(runId).snapshot?.recipe?.provision ?? []
}

/** Reuse the setup owner's allocations while keeping this conversation's run label. */
export function readTreeRecipeSnapshot(runId: string) {
  const stored = readSnapshot(runId)
  if (stored.snapshot) return stored
  const run = db()
    .query<{ worktree: string | null; project_record_id: string | null }, [string]>(
      "SELECT worktree, project_record_id FROM run WHERE record_id=? AND worktree_source='recipe'",
    )
    .get(runId)
  if (!run?.worktree || !run.project_record_id) return stored
  const ownerId = worktreeNameRunId(run.worktree)
  if (!ownerId) return stored
  const owner = db()
    .query('SELECT 1 FROM run WHERE record_id=? AND worktree=? AND project_record_id=?')
    .get(ownerId, run.worktree, run.project_record_id)
  return owner ? { ...stored, snapshot: readSnapshot(ownerId).snapshot } : stored
}
