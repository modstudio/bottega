import { describe, expect, test } from 'bun:test'
import { strayWorktreeDecision } from './stray-worktree-decision.ts'

const expiresAt = '2026-12-31T00:00:00.000Z'

describe('stray worktree decision', () => {
  test('keeps a claimed directory', () => {
    expect(
      strayWorktreeDecision({ established: true, claimed: true, expired: true, expiresAt }),
    ).toEqual({ action: 'keep-claimed', owner: 'recorded worktree claim' })
  })

  test('keeps a recently modified directory', () => {
    expect(
      strayWorktreeDecision({
        established: true,
        claimed: false,
        expired: false,
        expiresAt,
      }),
    ).toEqual({ action: 'keep-recent', expiresAt })
  })

  test('archives a stale unclaimed directory', () => {
    expect(
      strayWorktreeDecision({
        established: true,
        claimed: false,
        expired: true,
        expiresAt,
      }),
    ).toEqual({ action: 'archive' })
  })

  test('only reports an unestablished directory', () => {
    expect(
      strayWorktreeDecision({ established: false, claimed: false, expired: true, expiresAt }),
    ).toEqual({ action: 'report-only', owner: 'failed observation: directory' })
  })
})
