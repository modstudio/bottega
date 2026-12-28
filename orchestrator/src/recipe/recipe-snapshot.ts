// concern: recorded recipe snapshot reads
/** Reads the recipe captured for a run's tree. */
import { db } from '../database/db.ts'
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
