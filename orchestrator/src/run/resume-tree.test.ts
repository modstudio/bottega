import { describe, expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { realpathOrSpelled, withoutTrailingSeparators } from '../git/checkout-identity.ts'
import {
  continuationBranchAvailability,
  continuationBranchPlan,
  cursorTreeHoldsBranch,
  cursorTreeResumePlan,
  parseWorktreeList,
  type ResumeTreeFacts,
  resumeCreationOptions,
  resumeTreePlan,
} from './resume-tree.ts'

const base: ResumeTreeFacts = {
  rootId: '3970',
  branch: 'technical/ADN-123-orch-3970',
  recordedTreeMatches: false,
  commandTemplate: false,
  branchTip: 'branch-tip',
  retainedTip: 'retained-tip',
  recordedTip: 'recorded-tip',
  pushed: { source: 'absent', tip: null },
  pushedRelation: null,
  pushedCommitterDate: null,
  candidateCommitterDate: null,
  retryCommand: `${PLATFORM_SLUG} tree open 3970`,
}

const worktrees = parseWorktreeList(`worktree /projects/workshop
HEAD aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa
branch refs/heads/main

worktree /projects/workshop/.claude/worktrees/orch-5931
HEAD bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
branch refs/heads/DEV-878-orch-5931

worktree /projects/workshop/.claude/worktrees/landing
HEAD bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
branch refs/heads/DEV-878-orch-5931
`)

describe('continuation branch availability', () => {
  test('identifies only the named cursor tree as the branch holder', () => {
    const cursorPath = '/projects/workshop/.claude/worktrees/landing'

    expect(cursorTreeHoldsBranch('DEV-878-orch-5931', worktrees, cursorPath)).toBe(true)
    expect(cursorTreeHoldsBranch('DEV-878-orch-5931', worktrees, '/projects/workshop')).toBe(false)
    expect(cursorTreeHoldsBranch('DEV-878-orch-5931', worktrees, null)).toBe(false)
  })

  test('compares paths after adapter-style trailing-separator normalization', () => {
    const canonicalPath = (path: string): string =>
      withoutTrailingSeparators(realpathOrSpelled(path))
    const recordedTreePath = canonicalPath('/projects/workshop/.claude/worktrees/orch-5931///')
    const canonicalWorktrees = worktrees.slice(0, 2).map((worktree) => ({
      ...worktree,
      path: canonicalPath(worktree.path),
    }))

    expect(recordedTreePath).toBe('/projects/workshop/.claude/worktrees/orch-5931')
    expect(
      continuationBranchAvailability('DEV-878-orch-5931', recordedTreePath, canonicalWorktrees),
    ).toEqual({ action: 'continue' })
  })

  test('refuses a continuation branch held by another tree and names its path', () => {
    expect(
      continuationBranchAvailability(
        'DEV-878-orch-5931',
        '/projects/workshop/.claude/worktrees/orch-5931',
        worktrees.slice(0, 1).concat(worktrees.slice(2)),
      ),
    ).toEqual({ action: 'refuse', holdingPath: '/projects/workshop/.claude/worktrees/landing' })
  })

  test('uses the named clean cursor tree when it is the sole other branch holder', () => {
    const cursorPath = '/projects/workshop/.claude/worktrees/landing'
    expect(
      continuationBranchAvailability(
        'DEV-878-orch-5931',
        '/projects/workshop/.claude/worktrees/orch-5931',
        worktrees.slice(0, 1).concat(worktrees.slice(2)),
        [],
        { path: cursorPath, cleanliness: 'clean' },
      ),
    ).toEqual({ action: 'use-cursor-tree', path: cursorPath })
  })

  test('gives the named cursor tree precedence when an earlier turn recorded its path', () => {
    const cursorPath = '/projects/workshop/.claude/worktrees/landing'
    const cursorOnlyWorktrees = worktrees.slice(0, 1).concat(worktrees.slice(2))

    expect(
      continuationBranchAvailability(
        'DEV-878-orch-5931',
        '/projects/workshop/.claude/worktrees/orch-5931',
        cursorOnlyWorktrees,
        [cursorPath],
        { path: cursorPath, cleanliness: 'clean' },
      ),
    ).toEqual({ action: 'use-cursor-tree', path: cursorPath })
    expect(
      continuationBranchAvailability(
        'DEV-878-orch-5931',
        '/projects/workshop/.claude/worktrees/orch-5931',
        cursorOnlyWorktrees,
        [cursorPath],
        { path: cursorPath, cleanliness: 'dirty' },
      ),
    ).toEqual({ action: 'refuse', holdingPath: cursorPath })
  })

  test.each(['dirty', 'unknown'] as const)(
    'refuses the named cursor tree when its cleanliness is %s',
    (cleanliness) => {
      const cursorPath = '/projects/workshop/.claude/worktrees/landing'
      expect(
        continuationBranchAvailability(
          'DEV-878-orch-5931',
          '/projects/workshop/.claude/worktrees/orch-5931',
          worktrees.slice(0, 1).concat(worktrees.slice(2)),
          [],
          { path: cursorPath, cleanliness },
        ),
      ).toEqual({ action: 'refuse', holdingPath: cursorPath })
    },
  )

  test('refuses when the named clean cursor tree is not the sole other branch holder', () => {
    const cursorPath = '/projects/workshop/.claude/worktrees/landing'
    expect(
      continuationBranchAvailability(
        'DEV-878-orch-5931',
        '/projects/workshop/.claude/worktrees/recorded',
        worktrees,
        [],
        { path: cursorPath, cleanliness: 'clean' },
      ),
    ).toEqual({
      action: 'refuse',
      holdingPath: '/projects/workshop/.claude/worktrees/orch-5931',
    })
  })

  test('refuses when the named clean cursor tree is the first of two other branch holders', () => {
    const cursorPath = '/projects/workshop/.claude/worktrees/landing'
    const cursorFirstWorktrees = [worktrees[2]!, worktrees[1]!]

    expect(
      continuationBranchAvailability(
        'DEV-878-orch-5931',
        '/projects/workshop/.claude/worktrees/recorded',
        cursorFirstWorktrees,
        [],
        { path: cursorPath, cleanliness: 'clean' },
      ),
    ).toEqual({ action: 'refuse', holdingPath: cursorPath })
  })

  test("allows the chain's own recorded tree to hold the continuation branch", () => {
    expect(
      continuationBranchAvailability(
        'DEV-878-orch-5931',
        '/projects/workshop/.claude/worktrees/orch-5931',
        worktrees.slice(0, 2),
      ),
    ).toEqual({ action: 'continue' })
  })

  test("allows another turn's recorded tree to hold the continuation branch", () => {
    expect(
      continuationBranchAvailability(
        'DEV-878-orch-5931',
        '/projects/workshop/.claude/worktrees/latest',
        worktrees.slice(0, 2),
        ['/projects/workshop/.claude/worktrees/orch-5931'],
      ),
    ).toEqual({ action: 'continue' })
  })

  test('allows a continuation branch that is not checked out', () => {
    expect(
      continuationBranchAvailability(
        'DEV-912-orch-6044',
        '/projects/workshop/.claude/worktrees/orch-6044',
        worktrees,
      ),
    ).toEqual({ action: 'continue' })
  })
})

describe('resume tree decision', () => {
  test('turns a cursor-tree availability ruling into the cursor attachment plan', () => {
    expect(
      cursorTreeResumePlan({
        availability: { action: 'use-cursor-tree', path: '/worktrees/landing' },
        branch: 'DEV-2577-orch-root',
        branchTip: 'cursor-tip',
        rootId: 'root-run',
      }),
    ).toEqual({
      action: 'attach-cursor-tree',
      branch: 'DEV-2577-orch-root',
      path: '/worktrees/landing',
      tip: 'cursor-tip',
      tipSource: 'branch ref',
      rootId: 'root-run',
    })
  })

  test('attaches the matching recorded tree without requiring a recoverable tip', () => {
    expect(
      resumeTreePlan({
        ...base,
        recordedTreeMatches: true,
        branchTip: null,
        retainedTip: null,
        recordedTip: null,
      }),
    ).toEqual({
      action: 'attach-recorded',
      branch: 'technical/ADN-123-orch-3970',
      tip: null,
      tipSource: null,
      rootId: '3970',
    })
  })

  test('recreates the recorded branch through the Git fallback', () => {
    expect(resumeTreePlan(base)).toEqual({
      action: 'recreate-on-branch',
      branch: 'technical/ADN-123-orch-3970',
      existingBranch: 'technical/ADN-123-orch-3970',
      tip: 'branch-tip',
      tipSource: 'branch ref',
      rootId: '3970',
    })
  })

  test('recreates through the declared lifecycle before restoring the tip', () => {
    expect(resumeTreePlan({ ...base, commandTemplate: true })).toEqual({
      action: 'recreate-then-restore',
      branch: 'technical/ADN-123-orch-3970',
      existingBranch: 'technical/ADN-123-orch-3970',
      tip: 'branch-tip',
      tipSource: 'branch ref',
      rootId: '3970',
    })
  })

  test('refuses when no retained tip exists', () => {
    expect(
      resumeTreePlan({ ...base, branchTip: null, retainedTip: null, recordedTip: null }),
    ).toEqual({
      action: 'refuse',
      branch: 'technical/ADN-123-orch-3970',
      tip: null,
      tipSource: null,
      rootId: '3970',
    })
  })

  test.each([
    ['branch ref', base, 'branch-tip'],
    ['retained ref', { ...base, branchTip: null }, 'retained-tip'],
    ['recorded close-out tip', { ...base, branchTip: null, retainedTip: null }, 'recorded-tip'],
  ] as const)('uses the %s tip before lower-precedence sources', (_name, facts, tip) => {
    expect(resumeTreePlan(facts)).toMatchObject({ action: 'recreate-on-branch', tip })
  })
})

describe('continuation branch decision', () => {
  test('rejects the mutation that lets the root branch override the latest turn branch and tip', () => {
    expect(
      continuationBranchPlan({
        latestBranch: 'DEV-623-orch-4286',
        latestBranchTip: 'checkpoint-tip',
        rootBranch: 'DEV-623-orch-4285',
      }),
    ).toEqual({
      branch: 'DEV-623-orch-4286',
      tip: 'checkpoint-tip',
      source: 'latest turn branch',
    })
  })

  test('rejects the mutation that reuses a latest turn branch after its ref is gone', () => {
    expect(
      continuationBranchPlan({
        latestBranch: 'DEV-623-orch-4286',
        latestBranchTip: null,
        rootBranch: 'DEV-623-orch-4285',
      }),
    ).toEqual({
      branch: 'DEV-623-orch-4285',
      tip: null,
      source: 'root retained branch',
    })
  })
})

describe('resume creation decision', () => {
  const plan = resumeTreePlan({ ...base, commandTemplate: true })
  if (
    plan.action === 'attach-recorded' ||
    plan.action === 'attach-cursor-tree' ||
    plan.action === 'refuse'
  ) {
    throw new Error('bad fixture')
  }

  test('rejects passing the existing branch to a command-template create tool', () => {
    expect(resumeCreationOptions(plan, 'command-template')).toEqual({
      baseRef: 'branch-tip',
      existingBranch: undefined,
      existingBranchTip: undefined,
      useCreateTool: true,
    })
  })

  test('rejects minting a new branch or skipping provisioning for a tracked or inline recipe', () => {
    expect(resumeCreationOptions(plan, 'recipe')).toEqual({
      baseRef: undefined,
      existingBranch: 'technical/ADN-123-orch-3970',
      existingBranchTip: 'branch-tip',
      useCreateTool: true,
    })
  })

  test('rejects invoking a tool or minting a new branch for built-in Git creation', () => {
    expect(resumeCreationOptions(plan, 'built-in-git')).toEqual({
      baseRef: undefined,
      existingBranch: 'technical/ADN-123-orch-3970',
      existingBranchTip: 'branch-tip',
      useCreateTool: false,
    })
  })
})

test.each([
  [
    'local fast-forward',
    'local',
    'pushed-ahead',
    101,
    'pushed',
    { advance: { from: 'local', retryCommand: base.retryCommand } },
  ],
  [
    'local diverged',
    'local',
    'diverged',
    101,
    'local',
    { notice: expect.stringContaining('pushed') },
  ],
  ['local ahead', 'local', 'candidate-ahead', 101, 'local', {}],
  ['snapshot ahead', null, 'candidate-ahead', 101, 'retained-tip', {}],
  ['snapshot equal', null, 'same', 101, 'retained-tip', {}],
  ['snapshot behind', null, 'pushed-ahead', 101, 'pushed', {}],
  ['snapshot unavailable', null, null, 101, 'pushed', {}],
  [
    'newer pushed',
    null,
    'diverged',
    99,
    'pushed',
    { notice: expect.stringContaining('retained ref retained-tip') },
  ],
  [
    'snapshot newer',
    null,
    'diverged',
    101,
    null,
    { reason: expect.stringContaining('retained ref retained-tip') },
  ],
  [
    'equal committer dates',
    null,
    'diverged',
    100,
    null,
    { reason: expect.stringContaining('git branch technical/ADN-123-orch-3970 pushed') },
  ],
] as const)(
  'plans recovery with %s from plain facts',
  (_label, branchTip, pushedRelation, candidateCommitterDate, tip, details) => {
    expect(
      resumeTreePlan({
        ...base,
        branchTip,
        pushed: { source: 'fresh', tip: 'pushed' },
        pushedRelation,
        pushedCommitterDate: 100,
        candidateCommitterDate,
      }),
    ).toMatchObject({ tip, ...details })
  },
)
