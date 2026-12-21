import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { addRun } from '../../test/fixtures/store.ts'
import { addOpenCursorWorktree } from '../../test/fixtures/workflow.ts'
import { db, nowIso } from '../database/db.ts'
import { upsertProject } from '../project/projects.ts'
import { recordCreatedWorktreeClaims } from '../resources/resource-claims.ts'
import {
  absentClaimedHookTreeDecision,
  hookTreeSeedRequest,
  removeHookTree,
  removeHookTreeResult,
} from './tree.ts'

test('hook-tree seed request carries the command-line seed', () => {
  expect(
    hookTreeSeedRequest({
      requested: 'full',
      project: null,
      tool: null,
      baseRef: 'main',
    }),
  ).toMatchObject({ requested: 'full', baseRef: 'main' })
})

test('tree remove directs an ordinary run through close-out', async () => {
  const id = addRun({ agent: 'codex', job: 'implement', status: 'ok' })
  const path = `/no-such-ordinary-tree-${id}`
  db().query('UPDATE run SET worktree=?, cwd=? WHERE record_id=?').run(path, path, id)

  await expect(removeHookTree(path)).rejects.toThrow(`${PLATFORM_SLUG} run close-out ${id}`)
})

test('tree remove answers a cursor-named terminal run tree with the cursor remedy, not close-out', async () => {
  const id = addRun({ agent: 'codex', job: 'implement', status: 'ok' })
  const path = mkdtempSync(join(tmpdir(), 'hook-tree-named-'))
  try {
    db().query('UPDATE run SET worktree=?, cwd=? WHERE record_id=?').run(path, path, id)
    const cursor = addOpenCursorWorktree(db(), { project: 'segnavia', worktree: path })

    const refusal = await removeHookTree(path)
      .then(() => '')
      .catch((error) => String(error))

    expect(refusal).toContain(`ship-task workflow cursor ${cursor} names this tree; run ${id} owns`)
    expect(refusal).toContain(
      `${PLATFORM_SLUG} workflow next --cursor ${cursor} --project segnavia`,
    )
    expect(refusal).not.toContain('run close-out')
  } finally {
    rmSync(path, { recursive: true, force: true })
  }
})

test('tree remove gives an unrecorded project path a git removal command', async () => {
  const main = '/projects/hook-tree-removal'
  const path = `${main}/.claude/worktrees/unrecorded-tree`
  upsertProject({ recordId: newRecordId(), name: 'hook-tree-removal', path: main, settings: {} })

  await expect(removeHookTree(path)).rejects.toThrow(`git -C ${main} worktree remove ${path}`)
})

test('an absent path is absent only when a historical worktree claim names it', () => {
  expect(
    absentClaimedHookTreeDecision({ pathExists: false, hasHistoricalWorktreeClaim: true }),
  ).toBe('absent')
  expect(
    absentClaimedHookTreeDecision({ pathExists: true, hasHistoricalWorktreeClaim: true }),
  ).toBe('refuse')
  expect(
    absentClaimedHookTreeDecision({ pathExists: false, hasHistoricalWorktreeClaim: false }),
  ).toBe('refuse')
})

test('a repeated removal reports an absent tree from its released claim', async () => {
  const id = addRun({ agent: '(hook)', job: 'hook-tree', status: 'ok' })
  const path = `/no-such-released-hook-tree-${id}`
  db()
    .query(
      `INSERT INTO resource_claim
       (record_id,root_run_record_id,run_record_id,kind,allocation_key,state,claimed_at,settled_at)
       VALUES (?,?,?,'worktree',?,'released',?,?)`,
    )
    .run(newRecordId(), id, id, path, nowIso(), nowIso())

  expect(await removeHookTreeResult(path, 'operator-removal')).toEqual({ outcome: 'absent' })
})

function claimTwice(
  path: string,
  statuses: [string, string],
  jobs: [string, string] = ['hook-tree', 'landing-tree'],
): string[] {
  return jobs.map((job, index) => {
    const id = addRun({ agent: '(hook)', job, status: statuses[index] })
    db().query('UPDATE run SET worktree=?, cwd=? WHERE record_id=?').run(path, path, id)
    recordCreatedWorktreeClaims(db(), {
      rootRunId: id,
      runId: id,
      projectId: null,
      owned: true,
      path,
      head: 'abc',
      mintedBranch: null,
      label: id,
      claimedAt: nowIso(),
    })
    return id
  })
}

test('removing a tree claimed by two terminal lifecycle runs releases it once and answers a retry the same', async () => {
  const path = `/no-such-shared-lifecycle-tree-${newRecordId()}`
  claimTwice(path, ['ok', 'ok'])

  const first = await removeHookTreeResult(path, 'operator-removal')
  const retry = await removeHookTreeResult(path, 'operator-removal')

  expect(first.outcome).not.toBe('failed')
  expect(retry.outcome).toBe(first.outcome)
  const left = db().query('SELECT COUNT(*) n FROM run WHERE worktree=?').get(path) as { n: number }
  expect(left.n).toBe(0)
})

test('removing a tree claimed by a live and a terminal lifecycle run is held naming the live run', async () => {
  const path = `/no-such-live-shared-lifecycle-tree-${newRecordId()}`
  const [terminal, live] = claimTwice(path, ['ok', 'running'])

  const result = await removeHookTreeResult(path, 'operator-removal')

  expect(result.outcome).toBe('kept')
  if (result.outcome === 'kept') expect(result.reason).toContain(live!)
  const left = db().query('SELECT COUNT(*) n FROM run WHERE worktree=?').get(path) as { n: number }
  expect(left.n).toBe(2)
  expect(terminal).not.toBe(live)
})

test('removing a tree claimed by an ordinary and a lifecycle run is owned by the lifecycle run and clears both', async () => {
  const path = `/no-such-mixed-shared-tree-${newRecordId()}`
  const [ordinary, lifecycle] = claimTwice(path, ['ok', 'ok'], ['implement', 'hook-tree'])

  const first = await removeHookTreeResult(path, 'operator-removal')
  const retry = await removeHookTreeResult(path, 'operator-removal')

  expect(first.outcome).not.toBe('failed')
  expect(retry.outcome).toBe(first.outcome)
  const left = db().query('SELECT COUNT(*) n FROM run WHERE worktree=?').get(path) as { n: number }
  expect(left.n).toBe(0)
  const outcome = (id?: string) =>
    (
      db().query('SELECT close_out_outcome o FROM run WHERE record_id=?').get(id!) as {
        o: string | null
      }
    ).o
  expect(outcome(lifecycle)).not.toBeNull()
  expect(outcome(ordinary)).toBeNull()
})
