import { expect, spyOn, test } from 'bun:test'
import * as removal from '../worktree/worktree-directory-removal.ts'
import { sweepPendingWorktreeRemovals } from './cleanup-sweep-archive.ts'

test('pending removal sweep reports deleted, stayed and would-delete entries', () => {
  const log: unknown[] = []
  const errors: unknown[] = []
  const presentation = {
    log: (line: unknown) => log.push(line),
    error: (line: unknown) => errors.push(line),
    setExitCode: () => {},
    keptBranchLine: () => '',
  }
  const project = { name: 'fixture', path: '/repo' }
  const retry = spyOn(removal, 'deletePendingRemovals').mockImplementation((_repo, options) =>
    options?.dryRun
      ? { deleted: 0, stayed: [], wouldDelete: ['/pending/dry'] }
      : { deleted: 1, stayed: [{ path: '/pending/stayed', reason: 'denied' }], wouldDelete: [] },
  )
  try {
    sweepPendingWorktreeRemovals(project, { dryRun: false, presentation })
    sweepPendingWorktreeRemovals(project, { dryRun: true, presentation })
    expect(log).toEqual([
      'fixture: deleted 1 pending worktree directories',
      'fixture: would delete pending worktree directory /pending/dry',
    ])
    expect(errors).toEqual(['fixture: pending deletion of /pending/stayed: denied'])
  } finally {
    retry.mockRestore()
  }
})
