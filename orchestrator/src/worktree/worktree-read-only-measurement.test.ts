import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { addRun } from '../../test/fixtures/store.ts'
import { db } from '../database/db.ts'
import { sampleHostLoad } from '../host-load-sample.ts'
import type { RecipeSnapshot } from '../recipe/tracked-recipe-types.ts'
import { recordProvisioning } from './worktree.ts'

test('a read-only run measures its own declared entries, not the recorded writer recipe', () => {
  const path = mkdtempSync(join(tmpdir(), 'read-only-measurement-'))
  const runId = addRun({ agent: 'codex', job: 'review-lens' })
  const snapshot: RecipeSnapshot = {
    source: { path: `${PLATFORM_SLUG}.jsonc`, commit: 'base' },
    recipe: { create: [], provision: [{ path: 'writer-cache', method: 'clone' }] },
  }
  try {
    mkdirSync(join(path, 'reader-cache'))
    mkdirSync(join(path, 'writer-cache'))
    db()
      .query('UPDATE run SET recipe_snapshot=? WHERE record_id=?')
      .run(JSON.stringify(snapshot), runId)

    recordProvisioning(
      {
        tool: { readonly_provision: [{ path: 'reader-cache', method: 'link' }] },
        cwd: path,
        mainProjectPath: path,
        runId,
        writes: false,
        readOnlyBase: 'HEAD',
        record: () => {},
        detached: false,
      },
      performance.now(),
      sampleHostLoad(),
      'ok',
      { path, branch: '', base: 'base', repoRoot: path, source: 'clone' },
    )

    expect(
      db()
        .query(`SELECT provisioning_kind, provisioning_outcome, provisioning_entry_roots
                FROM run WHERE record_id=?`)
        .get(runId),
    ).toEqual({
      provisioning_kind: 'read-only',
      provisioning_outcome: 'ok',
      provisioning_entry_roots: '["reader-cache"]',
    })
  } finally {
    rmSync(path, { recursive: true, force: true })
  }
})
