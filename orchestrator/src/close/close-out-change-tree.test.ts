import { afterAll, beforeAll, describe, expect, mock, spyOn, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  addProject,
  gitRepository,
  removeGitRepository,
} from '../../test/fixtures/offline-branch-landing.ts'
import { addRun } from '../../test/fixtures/store.ts'
import { db, nowIso } from '../database/db.ts'
import * as gitEnvironment from '../git/git-environment.ts'
import { recordCreatedWorktreeClaims } from '../resources/resource-claims.ts'
import { HOOK_TREE_JOB, LANDING_TREE_JOB } from '../run/synthetic-lifecycle-job.ts'
import { closeOutRun } from './close-out.ts'
import { type ReleaseChangeTree, releaseChangeTreeBeforeCloseOut } from './close-out-change-tree.ts'
import { CLOSE_OUT_INTENTS, type CloseOutIntent } from './tree-keep-decision.ts'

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
      hold: { held: false },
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
      hold: { held: false },
      naming: { action: 'proceed' },
      release: async () => ({ matched: false }),
    }),
  ).resolves.toBeNull()
  await expect(
    releaseChangeTreeBeforeCloseOut({
      runId,
      dryRun: false,
      intent: 'terminal',
      hold: { held: false },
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
          hold: { held: false },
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
          hold: { held: false },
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

describe('change-tree release by close-out intent', () => {
  const trees = {
    'hook tree': { job: HOOK_TREE_JOB, dirty: false },
    'clean landing tree': { job: LANDING_TREE_JOB, dirty: false },
    'dirty landing tree': { job: LANDING_TREE_JOB, dirty: true },
    'run tree': { job: 'implement', dirty: false },
  } as const
  type Tree = keyof typeof trees
  const allReleased: Record<Tree, boolean> = {
    'hook tree': true,
    'clean landing tree': true,
    'dirty landing tree': true,
    'run tree': true,
  }
  const onlyRunTree: Record<Tree, boolean> = {
    'hook tree': false,
    'clean landing tree': false,
    'dirty landing tree': false,
    'run tree': true,
  }
  const mayRelease: Record<CloseOutIntent, Record<Tree, boolean>> = {
    terminal: onlyRunTree,
    requested: onlyRunTree,
    // The sweep asks the landing tree's own release decision before it reaches close-out.
    sweep: { ...allReleased, 'hook tree': false },
    'operator-removal': allReleased,
    landed: allReleased,
    'failed-provision': allReleased,
  }

  const paths = { clean: '', dirty: '' }
  beforeAll(() => {
    paths.clean = gitRepository('close-out-intents-clean')
    paths.dirty = gitRepository('close-out-intents-dirty')
    writeFileSync(join(paths.dirty, 'uncommitted.txt'), 'unique work for the landing-tree hold\n')
  })
  afterAll(() => {
    removeGitRepository(paths.clean)
    removeGitRepository(paths.dirty)
  })

  for (const intent of CLOSE_OUT_INTENTS) {
    for (const tree of Object.keys(trees) as Tree[]) {
      const expected = mayRelease[intent][tree]
      test(`${intent} ${expected ? 'may release' : 'keeps'} a ${tree}`, async () => {
        const { job, dirty } = trees[tree]
        const path = dirty ? paths.dirty : paths.clean
        const runId = addRun({ agent: 'codex', job, status: 'ok' })
        db().query('UPDATE run SET worktree=? WHERE record_id=?').run(path, runId)
        const release = mock<ReleaseChangeTree>(async () => ({
          matched: true,
          result: { reports: [{ kind: 'keep', reason: 'release attempted' }] },
        }))

        await closeOutRun(runId, { intent, releaseChangeTree: release })

        expect(release).toHaveBeenCalledTimes(expected ? 1 : 0)
      })
    }
  }
})
