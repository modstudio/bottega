import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { addProject } from '../../test/fixtures/offline-branch-landing.ts'
import { addRun } from '../../test/fixtures/store.ts'
import { db } from '../database/db.ts'
import { ORCH_RUN_MARKER } from '../worktree/worktree-attribution.ts'
import { readTreeRecipeSnapshot } from './recipe-snapshot.ts'

test('a new conversation reusing a tree reads its setup allocations and retains its run label', () => {
  const path = mkdtempSync(join(tmpdir(), 'recipe-snapshot-reused-'))
  try {
    const projectRecordId = addProject('snapshot-reused', path)
    const setup = addRun({ agent: 'codex', job: 'implement', projectRecordId })
    const reuse = addRun({ agent: 'codex', job: 'implement', projectRecordId })
    const snapshot = {
      source: { path: 'recipe.jsonc', commit: 'fixture' },
      recipe: { create: [] },
      allocations: { ports: { web: 21000 }, databases: {}, strings: {}, index: 0 },
    }
    db()
      .query('UPDATE run SET worktree=?, recipe_snapshot=? WHERE record_id=?')
      .run(path, JSON.stringify(snapshot), setup)
    db()
      .query("UPDATE run SET worktree=?, worktree_source='recipe' WHERE record_id=?")
      .run(path, reuse)
    writeFileSync(join(path, ORCH_RUN_MARKER), `${setup}\n${path}\nsource: recipe\n`)
    expect(readTreeRecipeSnapshot(reuse)).toMatchObject({ rootRunId: reuse, snapshot })
    db().query('UPDATE run SET worktree=? WHERE record_id=?').run(`${path}-elsewhere`, setup)
    expect(readTreeRecipeSnapshot(reuse).snapshot).toBeNull()
  } finally {
    rmSync(path, { recursive: true, force: true })
  }
})
