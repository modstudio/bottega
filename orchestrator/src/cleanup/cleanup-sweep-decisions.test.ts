import { describe, expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  decideAbsentClaim,
  decideConversationProjectOwnership,
  decideFilesystemOrphanAfterInventory,
  decideFilesystemOrphanAfterRemoval,
  decideFilesystemOrphanCandidate,
  decideFilesystemOrphanUnderLock,
  decideProjectSweep,
  decideRecordedRunCloseOut,
  decideRecordedRunPointer,
  decideRecordedRunPostInventory,
  decideRecordedRunPreInventory,
  decideUnattendedReclaim,
  type FilesystemOrphanAfterInventoryFacts,
  type FilesystemOrphanAfterRemovalFacts,
  type FilesystemOrphanCandidateFacts,
  type FilesystemOrphanUnderLockFacts,
  isSweepCandidate,
  ownerIsGone,
  type RecordedRunCloseOutFacts,
  type RecordedRunPointerFacts,
  type RecordedRunPostInventoryFacts,
  type RecordedRunPreInventoryFacts,
  shouldExpireUnjudgedOwner,
  UNJUDGED_OWNER_WINDOW_MS,
} from './cleanup-sweep-decisions.ts'

describe('project sweep held worktrees', () => {
  test('runs with an empty variable when no worktree is held', () => {
    expect(decideProjectSweep({ heldPaths: [], honorsHeld: false, dryRun: false })).toEqual({
      action: 'run',
      environment: { BOTTEGA_HELD_WORKTREES: '' },
      execute: true,
    })
  })

  test('runs with held worktrees listed when the project honors them', () => {
    expect(
      decideProjectSweep({ heldPaths: ['/trees/a', '/trees/b'], honorsHeld: true, dryRun: false }),
    ).toEqual({
      action: 'run',
      environment: { BOTTEGA_HELD_WORKTREES: '/trees/a\n/trees/b' },
      execute: true,
    })
  })

  test('skips held worktrees without the declaration and names the remedy', () => {
    const decision = decideProjectSweep({
      heldPaths: ['/trees/a'],
      honorsHeld: false,
      dryRun: false,
    })
    expect(decision).toEqual({
      action: 'skip',
      reason:
        'held worktrees: /trees/a; declare worktree.sweep_honors_held once the project sweep skips every path listed in BOTTEGA_HELD_WORKTREES',
    })
  })
})

describe('conversation project ownership', () => {
  const root = { record_id: '10', projectRecordId: 'project-a' }
  const matchingChild = { record_id: '11', projectRecordId: 'project-a' }

  test.each([
    {
      name: 'matching root and members are owned',
      root,
      members: [root, matchingChild],
      expectedProjectRecordId: 'project-a',
      expected: { outcome: 'owned' },
    },
    {
      name: 'a missing root UUID is unknown',
      root: { record_id: '10', projectRecordId: null },
      members: [{ record_id: '10', projectRecordId: null }, matchingChild],
      expectedProjectRecordId: 'project-a',
      expected: {
        outcome: 'unknown',
        reason: 'conversation root 10 project UUID is missing; members 10=missing, 11=project-a',
      },
    },
    {
      name: 'a root outside the expected project is unknown',
      root,
      members: [root, matchingChild],
      expectedProjectRecordId: 'project-b',
      expected: {
        outcome: 'unknown',
        reason: 'conversation root 10 project UUID project-a does not match project project-b',
      },
    },
    {
      name: 'a member conflicting with its root is unknown',
      root,
      members: [root, { record_id: '11', projectRecordId: 'project-b' }],
      expectedProjectRecordId: 'project-a',
      expected: {
        outcome: 'unknown',
        reason: 'run 11 project UUID project-b conflicts with root 10 project UUID project-a',
      },
    },
  ])('$name', ({ root, members, expectedProjectRecordId, expected }) => {
    expect(decideConversationProjectOwnership({ root, members, expectedProjectRecordId })).toEqual(
      expected,
    )
  })
})

describe('absent claim reconciliation', () => {
  const releasable = {
    probe: 'absent' as const,
    owningRepository: 'known' as const,
    allTurnsTerminal: true,
    liveLeaseOrPid: false,
    landingInFlight: false,
    branchKept: false,
    recordedTip: null,
    recordedTipProbe: 'absent' as const,
  }

  test('settles an absent resource after every guard passes', () => {
    expect(decideAbsentClaim(releasable)).toEqual({ action: 'settle-absent' })
  })

  test('keeps a claim when its absence probe failed', () => {
    expect(decideAbsentClaim({ ...releasable, probe: 'failed' })).toEqual({
      action: 'keep',
      reason: 'absence probe failed',
    })
  })

  test('keeps a claim while any turn is live', () => {
    expect(decideAbsentClaim({ ...releasable, allTurnsTerminal: false })).toEqual({
      action: 'keep',
      reason: 'conversation has a live turn',
    })
  })

  test('keeps a branch while its landing is in flight', () => {
    expect(decideAbsentClaim({ ...releasable, landingInFlight: true })).toEqual({
      action: 'keep',
      reason: 'landing is in flight',
    })
  })

  test('restores an absent kept branch whose recorded tip remains', () => {
    expect(
      decideAbsentClaim({
        ...releasable,
        branchKept: true,
        recordedTip: 'a'.repeat(40),
        recordedTipProbe: 'present',
      }),
    ).toEqual({ action: 'restore-retained' })
  })

  test('settles a present kept branch as retained', () => {
    expect(decideAbsentClaim({ ...releasable, probe: 'present', branchKept: true })).toEqual({
      action: 'settle-retained',
    })
  })

  test('releases a kept branch whose recorded tip is gone or was not recorded', () => {
    expect(
      decideAbsentClaim({
        ...releasable,
        branchKept: true,
        recordedTip: 'b'.repeat(40),
      }),
    ).toEqual({ action: 'release-lost-tip' })
    expect(decideAbsentClaim({ ...releasable, branchKept: true })).toEqual({
      action: 'release-lost-tip',
    })
  })

  test('every lifecycle guard wins over kept-branch settlement', () => {
    const kept = { ...releasable, probe: 'present' as const, branchKept: true }
    expect(decideAbsentClaim({ ...kept, owningRepository: 'unknown-present' })).toEqual({
      action: 'keep',
      reason: 'owning repository unknown',
    })
    expect(decideAbsentClaim({ ...kept, probe: 'failed' })).toEqual({
      action: 'keep',
      reason: 'absence probe failed',
    })
    expect(decideAbsentClaim({ ...kept, allTurnsTerminal: false })).toEqual({
      action: 'keep',
      reason: 'conversation has a live turn',
    })
    expect(decideAbsentClaim({ ...kept, liveLeaseOrPid: true })).toEqual({
      action: 'keep',
      reason: 'conversation has a live lease or pid',
    })
    expect(decideAbsentClaim({ ...kept, landingInFlight: true })).toEqual({
      action: 'keep',
      reason: 'landing is in flight',
    })
  })

  test('keeps a present resource that is not a kept branch', () => {
    expect(decideAbsentClaim({ ...releasable, probe: 'present', allTurnsTerminal: false })).toEqual(
      {
        action: 'keep',
        reason: 'resource is present',
      },
    )
  })

  test('keeps a claim with no project while its repository remains', () => {
    expect(decideAbsentClaim({ ...releasable, owningRepository: 'unknown-present' })).toEqual({
      action: 'keep',
      reason: 'owning repository unknown',
    })
  })

  test('settles a claim with no project after its repository disappears', () => {
    expect(decideAbsentClaim({ ...releasable, owningRepository: 'unknown-absent' })).toEqual({
      action: 'settle-absent',
    })
  })
})

describe('unjudged owner expiry', () => {
  const now = Date.parse('2026-09-23T12:00:00.000Z')
  const windowMs = UNJUDGED_OWNER_WINDOW_MS

  test('expires a run with no owner', () => {
    expect(
      shouldExpireUnjudgedOwner({
        ownerSessionId: null,
        ownerLastSeenAt: null,
        runLastActivityAt: now,
        coordinatorRun: false,
        now,
        windowMs,
      }),
    ).toBe(true)
  })

  test('keeps an old run whose owner was seen within the window', () => {
    expect(
      shouldExpireUnjudgedOwner({
        ownerSessionId: 'owner',
        ownerLastSeenAt: now - windowMs + 1,
        runLastActivityAt: now - windowMs * 2,
        coordinatorRun: false,
        now,
        windowMs,
      }),
    ).toBe(false)
  })

  test('expires a run whose owner was unseen beyond the window', () => {
    expect(
      shouldExpireUnjudgedOwner({
        ownerSessionId: 'owner',
        ownerLastSeenAt: now - windowMs - 1,
        runLastActivityAt: now - windowMs * 2,
        coordinatorRun: false,
        now,
        windowMs,
      }),
    ).toBe(true)
  })

  test('keeps recent run activity when the owner has no session-seen row', () => {
    expect(
      shouldExpireUnjudgedOwner({
        ownerSessionId: 'owner',
        ownerLastSeenAt: null,
        runLastActivityAt: now - windowMs + 1,
        coordinatorRun: false,
        now,
        windowMs,
      }),
    ).toBe(false)
  })

  test('expires an operator-owned coordinator run by run activity despite recent operator activity', () => {
    const facts = {
      ownerSessionId: 'operator:machine-id',
      ownerLastSeenAt: now - 60_000,
      runLastActivityAt: now - windowMs - 1,
      coordinatorRun: true,
      now,
      windowMs,
    }
    expect(ownerIsGone(facts)).toBe(true)
  })

  test('keeps an operator-owned run whose run activity is inside the window', () => {
    const facts = {
      ownerSessionId: 'operator:machine-id',
      ownerLastSeenAt: now - windowMs * 2,
      runLastActivityAt: now - windowMs + 1,
      coordinatorRun: true,
      now,
      windowMs,
    }
    expect(ownerIsGone(facts)).toBe(false)
  })

  test('keeps an ordinary operator-owned run while its operator was seen recently', () => {
    expect(
      ownerIsGone({
        ownerSessionId: 'operator:machine-id',
        ownerLastSeenAt: now - 60_000,
        runLastActivityAt: now - windowMs - 1,
        coordinatorRun: false,
        now,
        windowMs,
      }),
    ).toBe(false)
  })
})

describe('unattended residue reclaim', () => {
  const now = Date.parse('2026-09-23T12:00:00.000Z')
  const reclaimable = {
    kind: 'stale-run',
    ownerSessionId: 'owner',
    ownerLastSeenAt: now - UNJUDGED_OWNER_WINDOW_MS - 1,
    runLastActivityAt: now - UNJUDGED_OWNER_WINDOW_MS - 1,
    coordinatorRun: false,
    now,
    windowMs: UNJUDGED_OWNER_WINDOW_MS,
    liveness: 'dead' as const,
    uncommittedWork: false as const,
    runRecordExists: true,
  }

  for (const kind of ['stale-run', 'process', 'ref-guard', 'retained-ref', 'sandbox']) {
    test(`allows gone-owner ${kind} residue`, () => {
      expect(decideUnattendedReclaim({ ...reclaimable, kind })).toEqual({ action: 'allow' })
    })
  }

  test.each([
    ['recent owner', { ownerLastSeenAt: now - UNJUDGED_OWNER_WINDOW_MS + 1 }],
    ['live liveness', { liveness: 'live' as const }],
    ['unknown liveness', { liveness: 'unknown' as const }],
    ['uncommitted work', { uncommittedWork: true as const }],
    ['uninspectable work', { uncommittedWork: 'unknown' as const }],
    ['missing run record', { runRecordExists: false }],
    ['unlisted kind', { kind: 'worktree' }],
  ])('refuses %s', (_name, changed) => {
    expect(decideUnattendedReclaim({ ...reclaimable, ...changed }).action).toBe('keep')
  })
})

describe('sweep candidate selection', () => {
  test('includes terminal held and failed close-outs after their pointer is cleared', () => {
    expect(
      isSweepCandidate({
        status: 'ok',
        worktree: null,
        closeOutOutcome: 'held',
      }),
    ).toBe(true)
    expect(
      isSweepCandidate({
        status: 'failed',
        worktree: null,
        closeOutOutcome: 'failed',
      }),
    ).toBe(true)
    expect(
      isSweepCandidate({
        status: 'ok',
        worktree: null,
        closeOutOutcome: 'absent',
      }),
    ).toBe(false)
    expect(
      isSweepCandidate({
        status: 'ok',
        worktree: null,
        closeOutOutcome: 'released',
      }),
    ).toBe(false)
    expect(
      isSweepCandidate({
        status: 'running',
        worktree: '/tree',
        closeOutOutcome: null,
      }),
    ).toBe(false)
  })
})

describe('recorded run pointer ruling', () => {
  const cases: Array<{
    name: string
    facts: RecordedRunPointerFacts
    action: ReturnType<typeof decideRecordedRunPointer>['action']
  }> = [
    {
      name: 'an unchanged pointer proceeds',
      facts: { pointerUnchanged: true },
      action: 'proceed',
    },
    {
      name: 'a changed pointer skips before inventory',
      facts: { pointerUnchanged: false },
      action: 'skip',
    },
  ]

  for (const row of cases) {
    test(row.name, () => expect(decideRecordedRunPointer(row.facts).action).toBe(row.action))
  }
})

describe('recorded run pre-inventory ruling', () => {
  const cases: Array<{
    name: string
    facts: RecordedRunPreInventoryFacts
    expected: ReturnType<typeof decideRecordedRunPreInventory>
  }> = [
    {
      name: 'an unavailable pre-inventory is kept and fails cleanup',
      facts: { inventory: 'unavailable' },
      expected: {
        action: 'keep',
        keepReason: 'inventory unavailable',
        presentationError: 'inventory unavailable',
        cleanupFailed: true,
      },
    },
    {
      name: 'an available pre-inventory proceeds',
      facts: { inventory: 'ok' },
      expected: { action: 'proceed', cleanupFailed: false },
    },
    {
      name: 'an unnecessary pre-inventory proceeds',
      facts: { inventory: 'not-needed' },
      expected: { action: 'proceed', cleanupFailed: false },
    },
  ]

  for (const row of cases) {
    test(row.name, () => expect(decideRecordedRunPreInventory(row.facts)).toEqual(row.expected))
  }
})

describe('recorded run close-out ruling', () => {
  const cases: Array<{
    name: string
    facts: RecordedRunCloseOutFacts
    expected: ReturnType<typeof decideRecordedRunCloseOut>
  }> = [
    {
      name: 'dry released close-out is reported immediately',
      facts: { dry: true, outcome: 'released', detail: 'would release' },
      expected: { action: 'report', cleanupFailed: false },
    },
    {
      name: 'dry absent close-out is reported immediately',
      facts: { dry: true, outcome: 'absent', detail: 'already absent' },
      expected: { action: 'report', cleanupFailed: false },
    },
    {
      name: 'a forgotten close-out is reported immediately',
      facts: { dry: false, outcome: 'forgotten', detail: 'forgotten' },
      expected: { action: 'report', cleanupFailed: false },
    },
    {
      name: 'a released close-out proceeds to post-inventory',
      facts: { dry: false, outcome: 'released', detail: 'released' },
      expected: {
        action: 'proceed',
        closeOutcome: 'released',
        cleanupFailed: false,
      },
    },
    {
      name: 'an absent close-out proceeds to post-inventory',
      facts: { dry: false, outcome: 'absent', detail: 'absent' },
      expected: {
        action: 'proceed',
        closeOutcome: 'absent',
        cleanupFailed: false,
      },
    },
    {
      name: 'a failed close-out fails cleanup',
      facts: { dry: false, outcome: 'failed', detail: 'remove failed' },
      expected: {
        action: 'fail',
        keepReason: 'remove failed',
        presentationError: 'remove failed',
        cleanupFailed: true,
      },
    },
    {
      name: 'an explicit keep-tree hold retains its clearing instruction',
      facts: {
        dry: false,
        outcome: 'held',
        detail: 'held by explicit --keep-tree until cleared',
      },
      expected: {
        action: 'keep',
        keepReason: `held by explicit --keep-tree; clear with ${PLATFORM_SLUG} run discard <run-id>`,
        cleanupFailed: false,
      },
    },
  ]

  for (const row of cases) {
    test(row.name, () => expect(decideRecordedRunCloseOut(row.facts)).toEqual(row.expected))
  }
})

describe('recorded run post-inventory ruling', () => {
  const cases: Array<{
    name: string
    facts: RecordedRunPostInventoryFacts
    expected: ReturnType<typeof decideRecordedRunPostInventory>
  }> = [
    {
      name: 'an empty post-inventory releases the row',
      facts: { closeOutcome: 'released', inventory: 'empty' },
      expected: { action: 'released', cleanupFailed: false },
    },
    {
      name: 'an empty post-inventory reports an absent row',
      facts: { closeOutcome: 'absent', inventory: 'empty' },
      expected: { action: 'absent', cleanupFailed: false },
    },
    {
      name: 'an unavailable post-inventory is kept and fails cleanup',
      facts: { closeOutcome: 'released', inventory: 'unavailable' },
      expected: {
        action: 'inventory-unavailable',
        keepReason: 'inventory unavailable',
        presentationError: 'inventory unavailable',
        cleanupFailed: true,
      },
    },
    {
      name: 'a released close-out with leaked post-inventory is a leak',
      facts: { closeOutcome: 'released', inventory: 'leaked' },
      expected: {
        action: 'leak',
        keepReason: 'leaked Docker resources',
        presentationError: 'remove tool leaked Docker resources',
        cleanupFailed: true,
      },
    },
  ]

  for (const row of cases) {
    test(row.name, () => expect(decideRecordedRunPostInventory(row.facts)).toEqual(row.expected))
  }
})

describe('unmarked filesystem orphan candidate ruling', () => {
  type ExpectedRuling =
    | ({
        action: 'keep'
        keepLine: string
        keepReason: string
      } & ({ owner: string } | { expiresAt: string }))
    | Exclude<ReturnType<typeof decideFilesystemOrphanCandidate>, { action: 'keep' }>
  const base: FilesystemOrphanCandidateFacts = {
    projectName: 'example',
    marker: 'absent',
    markerRunId: null,
    nameRunId: '01990000-0000-7000-8000-000000001974',
    run: 'terminal',
    ownership: 'owned',
    orchOwned: false,
    readerClone: true,
    alive: false,
    removable: true,
    removalDetail: 'committed work is retained by its branch',
    uniqueCommitCount: 0,
    dirty: false,
    dirtyDetail: 'all work is committed',
    expired: false,
    expiresAt: '2027-01-01T00:00:00.000Z',
    dry: false,
  }
  const cases: Array<{
    name: string
    facts: FilesystemOrphanCandidateFacts
    expected: ExpectedRuling
    dryExpected?: ExpectedRuling
  }> = [
    {
      name: 'an unreadable marker expires',
      facts: { ...base, marker: 'unreadable', nameRunId: null },
      expected: {
        action: 'keep',
        keepLine: 'kept: ownership marker is unreadable; kept until 2027-01-01T00:00:00.000Z',
        keepReason: 'expires 2027-01-01T00:00:00.000Z',
        expiresAt: '2027-01-01T00:00:00.000Z',
      },
    },
    {
      name: 'a present non-UUID marker expires',
      facts: { ...base, marker: 'present', nameRunId: null, run: 'absent' },
      expected: {
        action: 'keep',
        keepLine: 'kept: ownership marker has no run UUID; kept until 2027-01-01T00:00:00.000Z',
        keepReason: 'expires 2027-01-01T00:00:00.000Z',
        expiresAt: '2027-01-01T00:00:00.000Z',
      },
    },
    {
      name: 'a marker UUID without a run row names the missing record',
      facts: {
        ...base,
        marker: 'present',
        markerRunId: base.nameRunId,
        nameRunId: null,
        run: 'absent',
      },
      expected: {
        action: 'keep',
        keepLine: 'kept: marker UUID has no run record; kept until 2027-01-01T00:00:00.000Z',
        keepReason: 'expires 2027-01-01T00:00:00.000Z',
        expiresAt: '2027-01-01T00:00:00.000Z',
      },
    },
    {
      name: 'a present owned removable marker tree is reclaimed',
      facts: {
        ...base,
        marker: 'present',
        markerRunId: base.nameRunId,
        nameRunId: null,
        orchOwned: true,
      },
      expected: { action: 'reclaim' },
      dryExpected: { action: 'dry-would-reclaim' },
    },
    {
      name: 'a marked tree with unknown run ownership expires',
      facts: {
        ...base,
        marker: 'present',
        markerRunId: base.nameRunId,
        nameRunId: null,
        ownership: 'unknown',
        orchOwned: true,
      },
      expected: {
        action: 'keep',
        keepLine: `kept: run ${base.nameRunId} cannot be attributed to this project; kept until 2027-01-01T00:00:00.000Z`,
        keepReason: 'expires 2027-01-01T00:00:00.000Z',
        expiresAt: '2027-01-01T00:00:00.000Z',
      },
    },
    {
      name: 'a marked tree with unknown run ownership is kept while its run is alive',
      facts: {
        ...base,
        marker: 'present',
        markerRunId: base.nameRunId,
        nameRunId: null,
        ownership: 'unknown',
        orchOwned: true,
        alive: true,
        expired: true,
      },
      expected: {
        action: 'keep',
        keepLine: 'live — kept',
        keepReason: 'live — kept',
        owner: base.nameRunId!,
      },
    },
    {
      name: 'a present owned non-removable marker tree keeps its safety ruling',
      facts: {
        ...base,
        marker: 'present',
        markerRunId: base.nameRunId,
        nameRunId: null,
        orchOwned: true,
        removable: false,
        removalDetail: 'has local changes',
      },
      expected: {
        action: 'keep',
        keepLine: 'has local changes',
        keepReason: 'has local changes',
        owner: 'unique work',
      },
    },
    {
      name: 'a terminal clean unmarked run tree is reclaimed',
      facts: base,
      expected: { action: 'reclaim' },
      dryExpected: { action: 'dry-would-reclaim' },
    },
    {
      name: 'an unmarked run tree with no run row expires',
      facts: { ...base, run: 'absent' },
      expected: {
        action: 'keep',
        keepLine: `kept: unmarked tree names run ${base.nameRunId}, which has no run record; kept until 2027-01-01T00:00:00.000Z`,
        keepReason: 'expires 2027-01-01T00:00:00.000Z',
        expiresAt: '2027-01-01T00:00:00.000Z',
      },
    },
    {
      name: 'an unmarked tree whose run project is unknown expires',
      facts: { ...base, ownership: 'unknown' },
      expected: {
        action: 'keep',
        keepLine: `kept: unmarked tree names run ${base.nameRunId}, which cannot be attributed to this project; kept until 2027-01-01T00:00:00.000Z`,
        keepReason: 'expires 2027-01-01T00:00:00.000Z',
        expiresAt: '2027-01-01T00:00:00.000Z',
      },
    },
    {
      name: 'an expired unmarked tree whose run project is unknown is archived',
      facts: { ...base, ownership: 'unknown', expired: true },
      expected: { action: 'archive' },
      dryExpected: { action: 'dry-would-archive' },
    },
    {
      name: 'an expired unmarked tree whose run project is unknown is kept while the run is alive',
      facts: { ...base, ownership: 'unknown', expired: true, alive: true },
      expected: {
        action: 'keep',
        keepLine: `live — kept; wait for run ${base.nameRunId} to become terminal, then run ${PLATFORM_SLUG} machine sweep`,
        keepReason: 'live — kept',
        owner: base.nameRunId!,
      },
    },
    {
      name: 'an unmarked tree for a live run is kept',
      facts: { ...base, run: 'live' },
      expected: {
        action: 'keep',
        keepLine: `live — kept; wait for run ${base.nameRunId} to become terminal, then run ${PLATFORM_SLUG} machine sweep`,
        keepReason: 'live — kept',
        owner: base.nameRunId!,
      },
    },
    {
      name: 'an unmarked run-named tree without reader clone shape expires',
      facts: { ...base, readerClone: false },
      expected: {
        action: 'keep',
        keepLine: `kept: unmarked tree named for run ${base.nameRunId} is not a reader clone of this project; kept until 2027-01-01T00:00:00.000Z`,
        keepReason: 'expires 2027-01-01T00:00:00.000Z',
        expiresAt: '2027-01-01T00:00:00.000Z',
      },
    },
    {
      name: 'an unmarked tree whose unique work cannot be counted is kept',
      facts: { ...base, uniqueCommitCount: null },
      expected: {
        action: 'keep',
        keepLine:
          'could not count commits not on main; inspect the tree and remove it by hand, or escalate',
        keepReason: 'unique work could not be inspected',
        owner: 'failed observation: unique work could not be inspected',
      },
    },
    {
      name: 'an unmarked tree with unique commits names the count',
      facts: { ...base, uniqueCommitCount: 2 },
      expected: {
        action: 'keep',
        keepLine: `kept: 2 commits exist only in this clone; retain them in main or archive them, then run ${PLATFORM_SLUG} machine sweep`,
        keepReason: 'holds commits that exist only in this clone',
        owner: 'unique work',
      },
    },
    {
      name: 'an unmarked tree with reader edits is kept',
      facts: {
        ...base,
        dirty: true,
        dirtyDetail: 'has uncommitted or untracked changes',
      },
      expected: {
        action: 'keep',
        keepLine:
          `has uncommitted or untracked changes; preserve or discard those changes, then run ` +
          `${PLATFORM_SLUG} machine sweep`,
        keepReason: 'has uncommitted or untracked changes',
        owner: 'unique work',
      },
    },
    {
      name: 'an unmarked shared review clone expires without a run owner',
      facts: { ...base, nameRunId: null, run: 'absent' },
      expected: {
        action: 'keep',
        keepLine:
          'kept: folder name and marker have no run UUID; kept until 2027-01-01T00:00:00.000Z',
        keepReason: 'expires 2027-01-01T00:00:00.000Z',
        expiresAt: '2027-01-01T00:00:00.000Z',
      },
    },
  ]

  for (const row of cases) {
    test(row.name, () => {
      const actual = decideFilesystemOrphanCandidate(row.facts)
      expect(actual).toEqual(row.expected)
      if (actual.action === 'keep' && 'owner' in actual)
        expect(actual.owner).not.toBe('ownership cannot be attributed')
      if (row.dryExpected) {
        expect(decideFilesystemOrphanCandidate({ ...row.facts, dry: true })).toEqual(
          row.dryExpected,
        )
      }
    })
  }
})

describe('filesystem orphan under-lock ruling', () => {
  const cases: Array<{
    name: string
    facts: FilesystemOrphanUnderLockFacts
    expected: ReturnType<typeof decideFilesystemOrphanUnderLock>
  }> = [
    {
      name: 'a claimed worktree is kept before liveness checks',
      facts: {
        claimants: ['claim-run'],
        sharers: 0,
        lockedAlive: false,
      },
      expected: {
        action: 'claimed',
        keepLine: 'claimed by run(s) claim-run — kept',
        keepReason: 'claimed by run',
        cleanupFailed: false,
      },
    },
    {
      name: 'a remembered run pointer keeps the worktree',
      facts: {
        claimants: ['pointer-run'],
        sharers: 0,
        lockedAlive: false,
      },
      expected: {
        action: 'claimed',
        keepLine: 'claimed by run(s) pointer-run — kept',
        keepReason: 'claimed by run',
        cleanupFailed: false,
      },
    },
    {
      name: 'sharers before removal refuse',
      facts: { claimants: [], sharers: 1, lockedAlive: false },
      expected: {
        action: 'shared-before',
        keepLine: 'acquired by run(s)',
        keepReason: 'shared with live run(s)',
        cleanupFailed: true,
      },
    },
    {
      name: 'sharers take precedence when the tree is also live',
      facts: { claimants: [], sharers: 1, lockedAlive: true },
      expected: {
        action: 'shared-before',
        keepLine: 'acquired by run(s)',
        keepReason: 'shared with live run(s)',
        cleanupFailed: true,
      },
    },
    {
      name: 'an orphan that becomes live under the lock is kept',
      facts: { claimants: [], sharers: 0, lockedAlive: true },
      expected: {
        action: 'live',
        keepLine: 'live — kept',
        keepReason: 'live — kept',
        cleanupFailed: false,
      },
    },
    {
      name: 'an unshared non-live orphan proceeds to removal',
      facts: { claimants: [], sharers: 0, lockedAlive: false },
      expected: { action: 'remove', cleanupFailed: false },
    },
  ]

  for (const row of cases) {
    test(row.name, () => expect(decideFilesystemOrphanUnderLock(row.facts)).toEqual(row.expected))
  }
})

describe('filesystem orphan after-removal ruling', () => {
  const cases: Array<{
    name: string
    facts: FilesystemOrphanAfterRemovalFacts
    expected: ReturnType<typeof decideFilesystemOrphanAfterRemoval>
  }> = [
    {
      name: 'ownership refusal after removal is final',
      facts: {
        removed: true,
        removeDetail: 'removed',
        sharers: 0,
        ownershipRefusal: 'branch owner changed',
        ownershipWarning: null,
      },
      expected: {
        action: 'removal-refused',
        error: 'branch owner changed',
        keepLine: 'removal refused',
        keepReason: 'removal refused',
        ownershipWarning: null,
        cleanupFailed: true,
      },
    },
    {
      name: 'sharers after removal report acquired-during-cleanup',
      facts: {
        removed: true,
        removeDetail: 'removed',
        sharers: 1,
        ownershipRefusal: null,
        ownershipWarning: null,
      },
      expected: {
        action: 'shared-after',
        keepLine: 'acquired during cleanup by run(s)',
        keepReason: 'shared with live run(s)',
        ownershipWarning: null,
        cleanupFailed: true,
      },
    },
    {
      name: 'a refused remove result carries its error text',
      facts: {
        removed: false,
        removeDetail: 'tool declined removal',
        sharers: 0,
        ownershipRefusal: null,
        ownershipWarning: null,
      },
      expected: {
        action: 'removal-refused',
        error: 'tool declined removal',
        keepLine: 'removal refused',
        keepReason: 'removal refused',
        ownershipWarning: null,
        cleanupFailed: true,
      },
    },
    {
      name: 'an ownership warning is carried while proceeding',
      facts: {
        removed: true,
        removeDetail: 'removed',
        sharers: 0,
        ownershipRefusal: null,
        ownershipWarning: 'branch already absent',
      },
      expected: {
        action: 'proceed',
        ownershipWarning: 'branch already absent',
        cleanupFailed: false,
      },
    },
  ]

  for (const row of cases) {
    test(row.name, () =>
      expect(decideFilesystemOrphanAfterRemoval(row.facts)).toEqual(row.expected),
    )
  }
})

describe('filesystem orphan after-inventory ruling', () => {
  const cases: Array<{
    name: string
    facts: FilesystemOrphanAfterInventoryFacts
    expected: ReturnType<typeof decideFilesystemOrphanAfterInventory>
  }> = [
    {
      name: 'unavailable inventory is kept',
      facts: { runIdPresent: true, inventory: 'unavailable' },
      expected: {
        action: 'inventory-unavailable',
        keepLine: 'inventory unavailable',
        keepReason: 'inventory unavailable',
        cleanupFailed: true,
      },
    },
    {
      name: 'leaked inventory is kept',
      facts: { runIdPresent: true, inventory: 'leaked' },
      expected: {
        action: 'leaked',
        keepLine: 'leaked Docker resources',
        keepReason: 'leaked Docker resources',
        cleanupFailed: true,
      },
    },
    {
      name: 'empty inventory reports reclaimed',
      facts: { runIdPresent: true, inventory: 'empty' },
      expected: { action: 'reclaimed', cleanupFailed: false },
    },
    {
      name: 'a null run id means inventory is skipped and the tree counts reclaimed',
      facts: { runIdPresent: false, inventory: 'empty' },
      expected: { action: 'reclaimed', cleanupFailed: false },
    },
  ]

  for (const row of cases) {
    test(row.name, () =>
      expect(decideFilesystemOrphanAfterInventory(row.facts)).toEqual(row.expected),
    )
  }
})
