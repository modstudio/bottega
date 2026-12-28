import { expect, test } from 'bun:test'
import { addRun } from '../../test/fixtures/store.ts'
import { db } from '../database/db.ts'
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
