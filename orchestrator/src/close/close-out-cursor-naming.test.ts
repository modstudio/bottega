import { afterEach, describe, expect, mock, test } from 'bun:test'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { newRecordId } from '../../../shared/record-id.ts'
import { addRun } from '../../test/fixtures/store.ts'
import { addOpenCursorWorktree } from '../../test/fixtures/workflow.ts'
import { db } from '../database/db.ts'
import { removeHookTreeResult } from '../hook-tree/tree.ts'
import { RUNS_DIR } from '../run/run-artifacts.ts'
import { openCursorWorktrees } from '../workflow/workflow-cursor-worktrees.ts'
import { closeOutFixture, unmatchedChangeTreeRelease } from './close-out.fixture.ts'
import { closeOutRun as closeOutRunWithOptions } from './close-out.ts'
import type { CloseOutOptions } from './close-out-options.ts'

afterEach(() => mock.restore())

const closeOutRun = (id: string, options: Omit<CloseOutOptions, 'releaseChangeTree'>) =>
  closeOutRunWithOptions(id, { ...options, releaseChangeTree: unmatchedChangeTreeRelease })

describe('close-out of a tree named by an open workflow cursor', () => {
  for (const intent of ['terminal', 'sweep', 'requested'] as const) {
    test(`${intent} holds the named tree`, async () => {
      const fixture = closeOutFixture('owned')
      const number = addOpenCursorWorktree(db(), { project: 'segnavia', worktree: fixture.tree })
      try {
        const result = await closeOutRun(fixture.id, { intent })
        expect(result.outcome).toBe('held')
        expect(result.detail).toContain(`ship-task workflow cursor ${number} names this tree`)
        expect(result.detail).toContain(`workflow next --cursor ${number} --project segnavia`)
        expect(existsSync(fixture.tree)).toBe(true)
      } finally {
        rmSync(fixture.repo, { recursive: true, force: true })
      }
    })
  }

  for (const intent of ['operator-removal', 'failed-provision'] as const) {
    test(`${intent} proceeds and reports the cursor naming the tree`, async () => {
      const fixture = closeOutFixture('owned')
      const number = addOpenCursorWorktree(db(), { project: 'segnavia', worktree: fixture.tree })
      mkdirSync(join(RUNS_DIR, `sandbox-${fixture.id}`), { recursive: true })
      try {
        const result = await closeOutRun(fixture.id, { intent })
        expect(result.outcome).toBe('released')
        expect(result.detail).toContain(
          `open workflow cursor ${number} (ship-task, segnavia) worktree claim was cleared`,
        )
        expect(existsSync(fixture.tree)).toBe(false)
      } finally {
        rmSync(fixture.repo, { recursive: true, force: true })
      }
    })
  }

  test('landed proceeds and clears the cursor claim only when the branch is landed', async () => {
    const fixture = closeOutFixture('owned')
    const number = addOpenCursorWorktree(db(), { project: 'segnavia', worktree: fixture.tree })
    const run = db()
      .query<{ repo: string; branch: string }, [string]>(
        'SELECT repo,branch FROM run WHERE record_id=?',
      )
      .get(fixture.id)!
    const projectRecordId = db()
      .query<{ record_id: string }, [string]>('SELECT record_id FROM project WHERE name=?')
      .get(run.repo)!.record_id
    db()
      .query(
        `INSERT INTO branch_landing_record
         (record_id,project,project_record_id,branch,tip,pr_number,merge_commit,merged_at,recorded_at)
         VALUES (?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        newRecordId(),
        run.repo,
        projectRecordId,
        run.branch,
        '1234567890abcdef1234567890abcdef12345678',
        647,
        '1234567890abcdef1234567890abcdef12345678',
        '2026-11-20T00:00:00Z',
        '2026-11-20T00:00:01Z',
      )
    try {
      const result = await closeOutRunWithOptions(fixture.id, {
        intent: 'landed',
        releaseChangeTree: async (input) => {
          expect(input.landingProven).toBeTrue()
          return { matched: false }
        },
      })
      expect(result).toMatchObject({ outcome: 'released' })
      expect(result.clearedCursorClaims).toEqual([
        `open workflow cursor ${number} (ship-task, segnavia) worktree claim was cleared`,
      ])
      expect(existsSync(fixture.tree)).toBe(false)
    } finally {
      rmSync(fixture.repo, { recursive: true, force: true })
    }
  })

  test.each(['unlanded', 'unknown'] as const)(
    'landed holds a cursor-named tree when branch state is %s',
    async (landedNaming) => {
      const fixture = closeOutFixture(
        'owned',
        false,
        undefined,
        undefined,
        undefined,
        undefined,
        landedNaming,
      )
      const number = addOpenCursorWorktree(db(), { project: 'segnavia', worktree: fixture.tree })
      try {
        const result = await closeOutRun(fixture.id, { intent: 'landed' })
        expect(result).toMatchObject({ outcome: 'held' })
        expect(result.detail).toContain(`ship-task workflow cursor ${number} names this tree`)
        expect(existsSync(fixture.tree)).toBe(true)
      } finally {
        rmSync(fixture.repo, { recursive: true, force: true })
      }
    },
  )

  test('a failed cursor clear is reported in memory and in persisted close-out detail', async () => {
    const fixture = closeOutFixture('owned')
    const number = addOpenCursorWorktree(db(), { project: 'segnavia', worktree: fixture.tree })
    db().exec(
      `CREATE TRIGGER reject_cursor_clear_${number}
       BEFORE UPDATE ON workflow_cursor WHEN OLD.number=${number}
       BEGIN SELECT RAISE(ABORT,'cursor clear refused'); END`,
    )
    try {
      const result = await closeOutRun(fixture.id, { intent: 'operator-removal' })
      const persisted = db()
        .query<{ detail: string }, [string]>(
          'SELECT close_out_detail detail FROM run WHERE record_id=?',
        )
        .get(fixture.id)!
      const notice =
        `open workflow cursor ${number} (ship-task, segnavia) ` +
        'worktree claim could not be cleared'
      expect(result.detail).toContain(notice)
      expect(result.clearedCursorClaims).toBeUndefined()
      expect(persisted.detail).toContain(notice)
      expect(persisted.detail).not.toContain('worktree claim was cleared')
    } finally {
      db().exec(`DROP TRIGGER IF EXISTS reject_cursor_clear_${number}`)
      rmSync(fixture.repo, { recursive: true, force: true })
    }
  })

  test('terminal uses the cursor naming snapshot taken before the lock', async () => {
    let number = 0
    const fixture = closeOutFixture('owned', false, undefined, undefined, (tree) => {
      if (!number) number = addOpenCursorWorktree(db(), { project: 'segnavia', worktree: tree })
    })
    try {
      const result = await closeOutRun(fixture.id, { intent: 'terminal' })
      expect(number).toBeGreaterThan(0)
      expect(result.outcome).toBe('released')
      expect(result.detail).not.toContain('open workflow cursor')
      expect(existsSync(fixture.tree)).toBe(false)
    } finally {
      rmSync(fixture.repo, { recursive: true, force: true })
    }
  })
})

test('closing a continued run preserves the cursor-named change tree and its desire', async () => {
  const fixture = closeOutFixture('owned')
  try {
    const turn = addRun({
      agent: 'codex',
      job: 'implement',
      status: 'ok',
      parent: fixture.id,
    })
    db().query('UPDATE run SET worktree=? WHERE record_id=?').run(fixture.tree, turn)
    addOpenCursorWorktree(db(), { project: 'segnavia', worktree: fixture.tree })
    let desired = 'present'
    const result = await closeOutRunWithOptions(turn, {
      intent: 'terminal',
      releaseChangeTree: async () => {
        desired = 'released'
        return { matched: true, result: { reports: [{ kind: 'released' }] } }
      },
    })
    expect(result).toMatchObject({
      outcome: 'held',
      detail: expect.stringContaining('workflow cursor'),
    })
    expect(existsSync(fixture.tree)).toBeTrue()
    expect(desired).toBe('present')
  } finally {
    rmSync(fixture.repo, { recursive: true, force: true })
  }
})

test.each(['operator-removal', 'landed'] as const)(
  '%s releases a cursor-named tree with two terminal claimants',
  async (intent) => {
    const fixture = closeOutFixture('owned')
    try {
      db().query("UPDATE run SET job='hook-tree' WHERE record_id=?").run(fixture.id)
      const second = addRun({ agent: 'codex', job: 'landing-tree', status: 'ok' })
      db().query('UPDATE run SET worktree=? WHERE record_id=?').run(fixture.tree, second)
      addOpenCursorWorktree(db(), { project: 'segnavia', worktree: fixture.tree })
      if (intent === 'landed') {
        db()
          .query(
            `INSERT INTO branch_landing_record
           (record_id,project,project_record_id,branch,tip,pr_number,merge_commit,merged_at,recorded_at)
           SELECT ?,repo,project_record_id,branch,head_commit,647,head_commit,
                  '2026-11-20T00:00:00Z','2026-11-20T00:00:01Z'
           FROM run WHERE record_id=?`,
          )
          .run(newRecordId(), fixture.id)
      }
      const result = await removeHookTreeResult(fixture.tree, intent)
      expect(result.outcome).toBe('released')
      expect(existsSync(fixture.tree)).toBeFalse()
      expect(await openCursorWorktrees()).not.toContainEqual(
        expect.objectContaining({ worktree: fixture.tree }),
      )
      expect(db().query('SELECT worktree FROM run WHERE record_id=?').get(second)).toEqual({
        worktree: null,
      })
    } finally {
      rmSync(fixture.repo, { recursive: true, force: true })
    }
  },
)

test('a live claimant keeps a cursor-named tree during explicit removal', async () => {
  const fixture = closeOutFixture('owned')
  try {
    db().query("UPDATE run SET job='hook-tree' WHERE record_id=?").run(fixture.id)
    const live = addRun({ agent: 'codex', job: 'landing-tree', status: 'running' })
    db().query('UPDATE run SET worktree=? WHERE record_id=?').run(fixture.tree, live)
    addOpenCursorWorktree(db(), { project: 'segnavia', worktree: fixture.tree })
    const result = await removeHookTreeResult(fixture.tree, 'operator-removal')
    expect(result).toMatchObject({ outcome: 'kept', reason: expect.stringContaining(live) })
    expect(existsSync(fixture.tree)).toBeTrue()
    expect(await openCursorWorktrees()).toContainEqual(
      expect.objectContaining({ worktree: fixture.tree }),
    )
  } finally {
    rmSync(fixture.repo, { recursive: true, force: true })
  }
})
