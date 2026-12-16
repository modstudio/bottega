import { expect, test } from 'bun:test'
import { addRun } from '../../test/fixtures/store.ts'
import { db } from '../database/db.ts'
import { unmatchedChangeTreeRelease } from './close-out.fixture.ts'
import { closeOutRun, releaseRunFailoverAttempts } from './close-out.ts'

test('releasing a failover successor releases every held attempt oldest first', async () => {
  const predecessor = addRun({ agent: 'codex', job: 'diagnose', status: 'failed' })
  const successor = addRun({ agent: 'claude', job: 'diagnose', status: 'ok' })
  const holdUntil = '2099-01-01T00:00:00.000Z'
  db()
    .query(
      `UPDATE run SET worktree=?, keep_tree=1, keep_tree_until=?, keep_tree_reason=?
       WHERE record_id=?`,
    )
    .run('/no-such-failover-predecessor', holdUntil, 'filed-issue coordinator', predecessor)
  db()
    .query(
      `UPDATE run SET retry_of_record_id=?, worktree=?, keep_tree=1, keep_tree_until=?, keep_tree_reason=?
       WHERE record_id=?`,
    )
    .run(
      predecessor,
      '/no-such-failover-successor',
      holdUntil,
      'filed-issue coordinator',
      successor,
    )

  const close = (runId: string) =>
    closeOutRun(runId, { intent: 'terminal', releaseChangeTree: unmatchedChangeTreeRelease })
  expect((await close(predecessor)).outcome).toBe('held')
  expect((await close(successor)).outcome).toBe('held')
  expect((await releaseRunFailoverAttempts(successor)).map((result) => result.runId)).toEqual([
    predecessor,
    successor,
  ])
  expect((await close(predecessor)).outcome).toBe('absent')
  expect((await close(successor)).outcome).toBe('absent')
})
