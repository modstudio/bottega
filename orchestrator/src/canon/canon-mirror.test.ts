import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { categorizeFile } from '../../../shared/file-kind.ts'
import { classifyReviewTier } from '../review/review-tier-classifier.ts'
import { applyHydration } from './canon-apply.ts'
import { screenCanonMirrorError } from './canon-mirror.ts'
import { canonMirrorLintDecision } from './canon-mirror-lint-decision.ts'
import { canonMirrorMergeArgs, decideCanonMirrorMerge } from './canon-mirror-merge-decision.ts'
import { canonMirrorCommitBody } from './canon-mirror-revisions.ts'

const lintFinding = (rule: string, message: string) => ({
  file: 'AGENTS.md',
  line: 1,
  rule,
  message,
})

describe('canon mirror lint decision', () => {
  test('returns a warning without refusing numeral-only findings', () => {
    expect(
      canonMirrorLintDecision([lintFinding('canon/numeral', 'prose contains numeral 11')]),
    ).toEqual({
      refusal: null,
      warnings: ['canon lint warning: AGENTS.md:1 canon/numeral prose contains numeral 11'],
    })
  })

  test('separates mixed error and numeral findings', () => {
    const decision = canonMirrorLintDecision([
      lintFinding('canon/history', 'prose narrates history'),
      lintFinding('canon/numeral', 'prose contains numeral 11'),
    ])
    expect(decision.refusal).toBe('canon lint found 1 findings: AGENTS.md:1 prose narrates history')
    expect(decision.refusal).not.toContain('numeral')
    expect(decision.warnings).toEqual([
      'canon lint warning: AGENTS.md:1 canon/numeral prose contains numeral 11',
    ])
  })
})

describe('canon mirror commit body', () => {
  test('lists each changed path with latest store revision operation and reason', () => {
    expect(
      canonMirrorCommitBody([
        { path: 'AGENTS.md', revision: 'rev-2', op: 'update', reason: 'tighten rule' },
        {
          path: '.agents/rules/new.md',
          revision: 'rev-1',
          op: 'create',
          reason: 'add rule',
        },
      ]),
    ).toBe(
      '.agents/rules/new.md\nRevision: rev-1\nOperation: create\nReason: add rule\n\n' +
        'AGENTS.md\nRevision: rev-2\nOperation: update\nReason: tighten rule',
    )
  })
})

const mergeFacts = {
  shipLevel: 'auto',
  headMatches: true,
  copy: { exact: true as const },
  requiredChecks: ['ci'],
  mergeQueue: false,
  proof: { admitted: true as const },
}

describe('canon mirror merge decision', () => {
  test('merges a proven exact copy with ship autonomy', () => {
    expect(decideCanonMirrorMerge(mergeFacts)).toEqual({ action: 'merge' })
  })

  test.each([
    [{ shipLevel: 'review' }, 'ship autonomy is review'],
    [{ headMatches: false }, 'does not match'],
    [
      { copy: { exact: false as const, reason: 'unexpected changed path' } },
      'unexpected changed path',
    ],
    [{ requiredChecks: [] }, 'no required checks declared'],
  ] as const)('holds a publication when a merge predicate fails', (facts, reason) => {
    expect(decideCanonMirrorMerge({ ...mergeFacts, ...facts })).toEqual({
      action: 'hold',
      reason: expect.stringContaining(reason),
    })
  })
})

test('generated canon directory links classify as tier-zero docs', () => {
  for (const path of ['.claude/rules', '.agents/rules/contexts']) {
    expect(categorizeFile(path)).toBe('docs')
    expect(classifyReviewTier({ files: [{ path, insertions: 1, deletions: 1 }] })).toMatchObject({
      tier: 0,
      risk: 0,
      size: 0,
    })
  }
})

test('merge binds gh to the pushed head commit', () => {
  expect(canonMirrorMergeArgs(42, 'abc123', 'rebase')).toEqual([
    'gh',
    'pr',
    'merge',
    '42',
    '--rebase',
    '--match-head-commit',
    'abc123',
  ])
})

test('secret-shaped command failures keep their non-secret text', () => {
  expect(screenCanonMirrorError(new Error('gh failed: token=abc123'))).toBe(
    'gh failed: [withheld: assignment]',
  )
})

test('unrecognised git object ids are masked as spans', () => {
  const sha = '0123456789abcdef0123456789abcdef01234567'
  expect(screenCanonMirrorError(`refusing remote branch at ${sha}`)).toBe(
    'refusing remote branch at [withheld: hex-run]',
  )
})

test('hydration refuses a symlinked ancestor directory', () => {
  const root = mkdtempSync(join(tmpdir(), 'canon-apply-symlink-'))
  const outside = mkdtempSync(join(tmpdir(), 'canon-apply-outside-'))
  try {
    mkdirSync(join(root, '.agents'))
    symlinkSync(outside, join(root, '.agents', 'rules'))
    expect(() =>
      applyHydration(root, {
        writes: [{ path: '.agents/rules/guard.md', body: 'guard\n' }],
        deletes: [],
        links: [],
      }),
    ).toThrow('symlinked ancestor')
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})
