import { expect, test } from 'bun:test'
import { newRecordId } from '../../../shared/record-id.ts'
import { addRun } from '../../test/fixtures/store.ts'
import { db } from '../database/db.ts'
import { removeHookTree } from '../hook-tree/tree.ts'
import {
  landingTreeCursorBindingWarning,
  landingTreeSeedRequest,
  landingTreeSourceRun,
  releaseFailedLandingTree,
} from './tree.ts'

test('landing-tree seed request carries the recorded launch seed', () => {
  expect(
    landingTreeSeedRequest({
      requested: undefined,
      recordedLaunchSeed: 'recorded',
      project: null,
      tool: null,
      baseRef: 'tip',
    }),
  ).toMatchObject({ requested: undefined, inherited: 'recorded', baseRef: 'tip' })
})

test('landing tree opening resolves a root run by its UUID', () => {
  const root = addRun({ agent: 'codex', job: 'implement', status: 'ok' })
  expect(landingTreeSourceRun(root)).toMatchObject({
    root: { record_id: root },
    latest: { record_id: root },
  })
})

test('landing tree opening resolves a turn to its root and latest UUID', () => {
  const root = addRun({ agent: 'codex', job: 'implement', status: 'asking' })
  const turn = addRun({ agent: 'codex', job: 'implement', status: 'ok', parent: root, turn: 2 })
  expect(landingTreeSourceRun(turn)).toMatchObject({
    root: { record_id: root },
    latest: { record_id: turn },
  })
})

test('landing tree cursor binding failure before cursor load returns a warning named by record id', async () => {
  const cursorRecordId = newRecordId()
  const warning = await landingTreeCursorBindingWarning(
    cursorRecordId,
    '/work/landing',
    db(),
    async () => {
      throw new Error('binding unavailable')
    },
  )

  expect(warning).toBe(
    `workflow cursor ${cursorRecordId} argument binding failed: binding unavailable`,
  )
})

test('landing tree cursor binding failure after cursor load returns a warning named by number', async () => {
  const cursorRecordId = newRecordId()
  db().exec('PRAGMA foreign_keys=OFF')
  db()
    .query(`INSERT INTO workflow_cursor
      (record_id,number,project,workflow_slug,mode_slug,workflow_key,instance_id,session_id,
       workflow_version_record_id,catalogue_version_record_id,args,total_steps,created_at,updated_at)
      VALUES (?,98123,'fixture','explore','default','','instance',NULL,?,?,?,3,?,?)`)
    .run(
      cursorRecordId,
      newRecordId(),
      newRecordId(),
      '{malformed',
      new Date().toISOString(),
      new Date().toISOString(),
    )

  await expect(
    landingTreeCursorBindingWarning(cursorRecordId, '/work/landing', db()),
  ).resolves.toContain('workflow cursor 98123 argument binding failed:')
})

test('failed creation settles its worktree claim after the recipe already removed the directory', async () => {
  const id = addRun({ agent: '(architect)', job: 'landing-tree', status: 'failed' })
  const missing = `/no-such-landing-tree-${id}`
  db().query('UPDATE run SET worktree=?, cwd=? WHERE record_id=?').run(missing, missing, id)
  db()
    .query(
      `INSERT INTO resource_claim
       (record_id, root_run_record_id,run_record_id,kind,allocation_key,state,claimed_at)
       VALUES ('${newRecordId()}', ?,?,'worktree',?,'claimed',?)`,
    )
    .run(id, id, missing, '2026-09-22T00:00:00.000Z')

  expect(await releaseFailedLandingTree(id)).toEqual([])

  expect(
    db()
      .query("SELECT state FROM resource_claim WHERE root_run_record_id=? AND kind='worktree'")
      .get(id),
  ).toEqual({ state: 'absent' })
})

test('failed opening leaves an adopted change tree present', async () => {
  const id = addRun({ agent: '(architect)', job: 'landing-tree', status: 'failed' })
  const adopted = `/adopted-change-tree-${id}`
  db().query('UPDATE run SET worktree=?, cwd=? WHERE record_id=?').run(adopted, adopted, id)

  expect(await releaseFailedLandingTree(id, false)).toEqual([])
  expect(db().query('SELECT close_out_outcome FROM run WHERE record_id=?').get(id)).toEqual({
    close_out_outcome: null,
  })
})

test.each(['landing-tree', 'hook-tree'])(
  'tree remove settles an absent %s run found by its durable claim',
  async (job) => {
    const id = addRun({ agent: '(architect)', job, status: 'ok' })
    const missing = `/no-such-${job}-${id}`
    db()
      .query(
        `INSERT INTO resource_claim
         (record_id, root_run_record_id,run_record_id,kind,allocation_key,state,claimed_at)
         VALUES ('${newRecordId()}', ?,?,'worktree',?,'claimed',?)`,
      )
      .run(id, id, missing, '2026-09-23T00:00:00.000Z')

    await removeHookTree(missing)

    expect(db().query('SELECT close_out_outcome FROM run WHERE record_id=?').get(id)).toEqual({
      close_out_outcome: 'absent',
    })
    expect(
      db()
        .query("SELECT state FROM resource_claim WHERE root_run_record_id=? AND kind='worktree'")
        .get(id),
    ).toEqual({ state: 'absent' })
  },
)
