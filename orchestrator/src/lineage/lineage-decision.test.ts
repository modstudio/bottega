import { describe, expect, test } from 'bun:test'
import {
  decideLineage,
  decideTrunkForkPoint,
  type TrunkForkPointDecision,
  type TrunkForkPointFacts,
} from './lineage-decision.ts'
import { inspectGitLineage } from './lineage-git.ts'

describe('release lineage policy', () => {
  test('keeps a missing object as cannot-tell with the establishing command', () => {
    const relation = inspectGitLineage('/repo', 'missing-object', 'target', (_cwd, args) => ({
      exitCode: 128,
      output: `fatal: Not a valid object name ${args.at(-2)}`,
    }))
    expect(decideLineage({ kind: 'release', relation })).toEqual({
      answer: 'cannot-tell',
      relation: 'cannot-tell',
      reason:
        'git merge-base --is-ancestor missing-object target failed for evidence missing-object and target target: fatal: Not a valid object name missing-object',
      establishingCommand: 'git fetch --all --prune',
    })
  })

  test('accepts newer live evidence and unchanged descendants, but not changed descendants', () => {
    expect(decideLineage({ kind: 'release', relation: { kind: 'same' } }).answer).toBe('covered')
    expect(decideLineage({ kind: 'release', relation: { kind: 'evidence-descends' } }).answer).toBe(
      'covered',
    )
    expect(
      decideLineage({
        kind: 'release',
        relation: { kind: 'target-descends' },
        requiredPathChanged: false,
      }).answer,
    ).toBe('covered')
    expect(
      decideLineage({
        kind: 'release',
        relation: { kind: 'target-descends' },
        requiredPathChanged: true,
      }).answer,
    ).toBe('not-covered')
  })
})

describe('trunk fork-point policy', () => {
  const cannotTell = {
    kind: 'cannot-tell' as const,
    reason: 'git command failed',
    establishingCommand: 'git fetch --all --prune',
  }
  const base = {
    trunkConfigured: false,
    trunkName: 'main',
    recordedBase: 'recorded-base',
  }

  const cases: Array<[string, TrunkForkPointFacts, TrunkForkPointDecision]> = [
    [
      'resolved fork point',
      {
        ...base,
        trunk: { kind: 'resolved' as const },
        forkPoint: { kind: 'found' as const, commit: 'fork' },
      },
      { kind: 'selected', value: { commit: 'fork', usedRecordedFallback: false } },
    ],
    [
      'absent unconfigured trunk',
      { ...base, trunk: { kind: 'absent' as const }, forkPoint: null },
      { kind: 'selected', value: { commit: 'recorded-base', usedRecordedFallback: true } },
    ],
    [
      'unrelated unconfigured trunk',
      { ...base, trunk: { kind: 'resolved' as const }, forkPoint: { kind: 'unrelated' as const } },
      { kind: 'selected', value: { commit: 'recorded-base', usedRecordedFallback: true } },
    ],
    [
      'absent configured trunk',
      { ...base, trunkConfigured: true, trunk: { kind: 'absent' as const }, forkPoint: null },
      { kind: 'refusal', message: 'cannot find merge-base between the run tip and trunk main' },
    ],
    [
      'unrelated configured trunk',
      {
        ...base,
        trunkConfigured: true,
        trunk: { kind: 'resolved' as const },
        forkPoint: { kind: 'unrelated' as const },
      },
      { kind: 'refusal', message: 'cannot find merge-base between the run tip and trunk main' },
    ],
    [
      'unknowable trunk',
      { ...base, trunk: cannotTell, forkPoint: null },
      {
        kind: 'refusal',
        message: 'git command failed; establish it with git fetch --all --prune',
      },
    ],
    [
      'unknowable fork point',
      { ...base, trunk: { kind: 'resolved' as const }, forkPoint: cannotTell },
      {
        kind: 'refusal',
        message: 'git command failed; establish it with git fetch --all --prune',
      },
    ],
  ]

  test.each(cases)('%s', (_name, facts, expected) => {
    expect(decideTrunkForkPoint(facts)).toEqual(expected)
  })
})
