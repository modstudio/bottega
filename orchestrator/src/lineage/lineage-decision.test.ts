import { describe, expect, test } from 'bun:test'
import { decideLineage } from './lineage-decision.ts'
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
