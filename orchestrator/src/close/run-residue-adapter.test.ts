import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveRunsDirectory } from '../../../shared/state-directory.ts'
import { addRun } from '../../test/fixtures/store.ts'
import { db, writeTransaction } from '../database/db.ts'
import { runOwnedPaths } from '../run-owned-paths.ts'
import { prepareRunResidue, recordRunResidue } from './run-residue-adapter.ts'

test('teardown adapter records but does not remove a reported outside file', () => {
  const runId = addRun({ agent: 'codex', job: 'understand', status: 'ok' })
  const runsDir = resolveRunsDirectory(process.env)
  const paths = runOwnedPaths(runId, runId, runsDir)
  const tree = join(runsDir, 'reader-tree')
  const outsideDir = mkdtempSync(join(tmpdir(), 'orch-residue-'))
  const outside = join(outsideDir, 'store.db')
  const reply = join(paths.scratchDir, 'reply.json')
  mkdirSync(paths.scratchDir, { recursive: true })
  mkdirSync(paths.runtimeDir, { recursive: true })
  mkdirSync(tree, { recursive: true })
  writeFileSync(outside, 'fixture')
  writeFileSync(
    reply,
    JSON.stringify({ deliverables: [], narrative: null, files_written: [outside, 1] }),
  )
  db()
    .query('UPDATE run SET output_path=?,worktree=?,sandbox=? WHERE record_id=?')
    .run(reply, tree, 'host', runId)

  try {
    expect(prepareRunResidue(db(), runId)).toEqual([])
    writeFileSync(
      reply,
      `sandbox notice\n${JSON.stringify({ deliverables: [], narrative: null, files_written: [outside] })}`,
    )
    const candidates = prepareRunResidue(db(), runId)
    rmSync(tree, { recursive: true })
    rmSync(paths.runtimeDir, { recursive: true })
    const residue = writeTransaction(() => recordRunResidue(db(), candidates))
    expect(residue).toEqual([{ path: outside, reason: 'present after teardown' }])
    expect(existsSync(outside)).toBe(true)
    expect(
      JSON.parse(
        (
          db()
            .query('SELECT outside_worktree_writes value FROM run WHERE record_id=?')
            .get(runId) as { value: string }
        ).value,
      ),
    ).toEqual([{ path: outside, reason: 'present after teardown' }])
  } finally {
    rmSync(outsideDir, { recursive: true, force: true })
  }
})
