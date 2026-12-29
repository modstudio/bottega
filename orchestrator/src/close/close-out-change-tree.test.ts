import { expect, spyOn, test } from 'bun:test'
import { addProject } from '../../test/fixtures/offline-branch-landing.ts'
import { addRun } from '../../test/fixtures/store.ts'
import { db, nowIso } from '../database/db.ts'
import * as gitEnvironment from '../git/git-environment.ts'
import { recordCreatedWorktreeClaims } from '../resources/resource-claims.ts'
import { type ReleaseChangeTree, releaseChangeTreeBeforeCloseOut } from './close-out-change-tree.ts'

function recordedRun(): string {
  const runId = addRun({ agent: 'codex', job: 'change tree close-out' })
  db().query('UPDATE run SET worktree=? WHERE record_id=?').run('/tmp/change-tree', runId)
  return runId
}

test('change-tree close-out converts a kept reconcile report into a held result with its reason', async () => {
  const runId = recordedRun()
  const release: ReleaseChangeTree = async () => ({
    matched: true,
    result: { reports: [{ kind: 'keep', reason: 'live claim: attempt run-1' }] },
  })
  await expect(
    releaseChangeTreeBeforeCloseOut({
      runId,
      dryRun: false,
      intent: 'terminal',
      naming: { action: 'proceed' },
      release,
    }),
  ).resolves.toEqual({
    runId,
    worktree: '/tmp/change-tree',
    outcome: 'held',
    reportOutcome: 'kept',
    detail: 'live claim: attempt run-1',
  })
})

test('released and unmatched change-tree close-out reports fall through', async () => {
  const runId = recordedRun()
  await expect(
    releaseChangeTreeBeforeCloseOut({
      runId,
      dryRun: false,
      intent: 'terminal',
      naming: { action: 'proceed' },
      release: async () => ({ matched: false }),
    }),
  ).resolves.toBeNull()
  await expect(
    releaseChangeTreeBeforeCloseOut({
      runId,
      dryRun: false,
      intent: 'terminal',
      naming: { action: 'proceed' },
      release: async () => ({ matched: true, result: { reports: [{ kind: 'released' }] } }),
    }),
  ).resolves.toBeNull()
})

test.each([
  [{ outcome: 'absent' }, 'released'],
  [{ outcome: 'present' }, 'claimed'],
  ['unreadable', 'claimed'],
] as const)(
  'settles the minted branch after a change release with Git observation %j',
  async (observation, state) => {
    const path = '/tmp/change-tree'
    const projectId = addProject(
      `close-out-${state}-${observation === 'unreadable' ? observation : observation.outcome}`,
      path,
    )
    const runId = addRun({ agent: 'codex', job: 'implement', projectRecordId: projectId })
    db()
      .query('UPDATE run SET worktree=?, minted_branch=? WHERE record_id=?')
      .run(path, 'minted', runId)
    recordCreatedWorktreeClaims(db(), {
      rootRunId: runId,
      runId,
      projectId,
      owned: true,
      path,
      head: 'abc',
      mintedBranch: 'minted',
      label: runId,
      claimedAt: nowIso(),
    })
    const observeRef = spyOn(gitEnvironment, 'observeGitRef').mockImplementation(() => {
      if (observation === 'unreadable') throw new Error('could not read ref')
      return observation
    })
    try {
      await expect(
        releaseChangeTreeBeforeCloseOut({
          runId,
          intent: 'terminal',
          naming: { action: 'proceed' },
          release: async () => ({ matched: true, result: { reports: [{ kind: 'released' }] } }),
        }),
      ).resolves.toBeNull()
      expect(
        db()
          .query("SELECT state FROM resource_claim WHERE run_record_id=? AND kind='branch'")
          .get(runId),
      ).toEqual({ state })
      expect(observeRef).toHaveBeenCalledWith(path, 'refs/heads/minted')
    } finally {
      observeRef.mockRestore()
    }
  },
)

test.each(['absent', 'present'] as const)(
  'closing a turn settles its own deleted branch when its root branch is %s',
  async (rootOutcome) => {
    const path = '/tmp/change-tree'
    const projectId = addProject(`close-out-turn-${rootOutcome}`, path)
    const rootRunId = addRun({ agent: 'codex', job: 'implement', projectRecordId: projectId })
    const runId = addRun({
      agent: 'codex',
      job: 'implement',
      projectRecordId: projectId,
      parent: rootRunId,
      turn: 2,
    })
    for (const [owner, branch] of [
      [rootRunId, 'root-minted'],
      [runId, 'turn-minted'],
    ] as const) {
      db()
        .query('UPDATE run SET worktree=?, minted_branch=? WHERE record_id=?')
        .run(path, branch, owner)
      recordCreatedWorktreeClaims(db(), {
        rootRunId,
        runId: owner,
        projectId,
        owned: true,
        path,
        head: 'abc',
        mintedBranch: branch,
        label: owner,
        claimedAt: nowIso(),
      })
    }
    const observeRef = spyOn(gitEnvironment, 'observeGitRef').mockImplementation((_, ref) => ({
      outcome: ref === 'refs/heads/root-minted' ? rootOutcome : 'absent',
    }))
    try {
      await expect(
        releaseChangeTreeBeforeCloseOut({
          runId,
          intent: 'terminal',
          naming: { action: 'proceed' },
          release: async () => ({ matched: true, result: { reports: [{ kind: 'released' }] } }),
        }),
      ).resolves.toBeNull()
      expect(
        db()
          .query(
            "SELECT allocation_key, state FROM resource_claim WHERE root_run_record_id=? AND kind='branch' ORDER BY allocation_key",
          )
          .all(rootRunId),
      ).toEqual([
        {
          allocation_key: 'refs/heads/root-minted',
          state: rootOutcome === 'absent' ? 'released' : 'claimed',
        },
        { allocation_key: 'refs/heads/turn-minted', state: 'released' },
      ])
    } finally {
      observeRef.mockRestore()
    }
  },
)
