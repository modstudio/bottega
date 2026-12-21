import { describe, expect, test } from 'bun:test'
import {
  baselineGrowth,
  baselineSchema,
  type ReleasePredicateBaseline,
  releasePredicateViolations,
} from './check-release-predicates.ts'
import {
  cyclePath,
  type FileRead,
  measureReleasePredicates,
  type ReleasePredicate,
} from './measure-release-predicates.ts'

const entry = (over: Partial<ReleasePredicate>): ReleasePredicate => ({
  id: 'an-entry',
  file: 'a.ts',
  symbol: 'thing',
  verb: null,
  question: 'q',
  holders: [],
  remedyVerb: null,
  status: 'migrated',
  ...over,
})

const FILES: Record<string, FileRead> = { 'a.ts': 'function thing() {}' }
const KNOWN = new Set(['tree open', 'tree remove', 'run close-out', 'run discard'])

// Fixture register: open -> remove -> close-out -> open is one cycle; discard is a release verb
// that nothing names yet.
const REGISTER = [
  entry({ id: 'open-a', verb: 'tree open', remedyVerb: 'tree remove', status: 'pending' }),
  entry({ id: 'remove-a', verb: 'tree remove', remedyVerb: 'run close-out' }),
  entry({ id: 'close-a', verb: 'run close-out', remedyVerb: 'tree open' }),
  entry({ id: 'discard-a', verb: 'run discard', remedyVerb: null, holders: ['cursor'] }),
]

const run = (predicates: ReleasePredicate[], baseline: ReleasePredicateBaseline) =>
  releasePredicateViolations(
    predicates,
    measureReleasePredicates(predicates, FILES, KNOWN),
    baseline,
  )

const BASELINE: ReleasePredicateBaseline = {
  pending: ['open-a'],
  noSingleRemedy: ['discard-a'],
  remedyEdges: [
    { entry: 'open-a', from: 'tree open', to: 'tree remove' },
    { entry: 'remove-a', from: 'tree remove', to: 'run close-out' },
    { entry: 'close-a', from: 'run close-out', to: 'tree open' },
  ],
  cycles: [{ verbs: ['run close-out', 'tree open', 'tree remove'], reason: 'r' }],
}

describe('releasePredicateViolations', () => {
  test('passes when the register matches its baseline', () => {
    expect(run(REGISTER, BASELINE)).toEqual([])
  })

  test('mutation i: an entry whose remedy names a second release verb fails and names it', () => {
    const violations = run(
      [...REGISTER, entry({ id: 'open-b', verb: 'tree open', remedyVerb: 'run discard' })],
      BASELINE,
    )
    expect(
      violations.some((v) => v.startsWith('remedy edge: open-b: tree open -> run discard')),
    ).toBe(true)
    expect(violations.join('\n')).toContain('remedyVerb')
  })

  test('a remedy that is not a release verb is not an edge', () => {
    const registered = [
      ...REGISTER,
      entry({ id: 'open-c', verb: 'tree open', remedyVerb: 'project list' }),
    ]
    const known = new Set([...KNOWN, 'project list'])
    expect(
      releasePredicateViolations(
        registered,
        measureReleasePredicates(registered, FILES, known),
        BASELINE,
      ),
    ).toEqual([])
  })

  test('mutation ii: an extra pending entry fails', () => {
    const violations = run([...REGISTER, entry({ id: 'new-one', status: 'pending' })], BASELINE)
    expect(violations).toHaveLength(1)
    expect(violations[0]).toContain('pending: new-one')
  })

  test('mutation iii: a baseline cycle whose cause is gone fails as stale', () => {
    const broken = REGISTER.map((p) => (p.id === 'close-a' ? { ...p, remedyVerb: null } : p))
    const violations = run(broken, BASELINE)
    expect(violations.some((v) => v.startsWith('cycle: run close-out -> tree open'))).toBe(true)
    expect(violations.some((v) => v.startsWith('remedy edge: close-a'))).toBe(true)
  })

  test('a pending id that is migrated or gone must leave the baseline', () => {
    const migrated = REGISTER.map((p) => ({ ...p, status: 'migrated' as const }))
    expect(run(migrated, BASELINE)).toEqual([
      expect.stringContaining('open-a is no longer pending'),
    ])
    expect(run(REGISTER.slice(1), BASELINE).join('\n')).toContain('open-a is no longer registered')
  })

  test('a new cycle fails even when its edges are baselined', () => {
    const violations = run(REGISTER, { ...BASELINE, cycles: [] })
    expect(violations).toHaveLength(1)
    expect(violations[0]).toContain('new cycle')
  })

  test('an entry with holders and no remedy verb must be listed', () => {
    const violations = run([...REGISTER, entry({ id: 'bare', holders: ['lease'] })], BASELINE)
    expect(violations).toEqual([expect.stringContaining('no single remedy: bare')])
    expect(run(REGISTER, { ...BASELINE, noSingleRemedy: [] })).toEqual([
      expect.stringContaining('no single remedy: discard-a'),
    ])
  })

  test('a self-remedy is a retry, not an edge', () => {
    const registered = [
      ...REGISTER,
      entry({ id: 'retry', verb: 'tree open', remedyVerb: 'tree open' }),
    ]
    expect(run(registered, BASELINE)).toEqual([])
  })

  test('a broken register entry fails with the file to edit', () => {
    const violations = run([...REGISTER, entry({ id: 'x', file: 'nope.ts' })], BASELINE)
    expect(violations[0]).toContain('register: x: file nope.ts is missing')
  })
})

describe('cyclePath', () => {
  test('closes the walk back to its first verb', () => {
    const edge = (from: string, to: string) => ({ from, to, ids: [] })
    expect(cyclePath([edge('a', 'b'), edge('b', 'a')])).toBe('a -> b -> a')
  })
})

describe('baselineGrowth', () => {
  test('a grown bucket fails naming the entry, in every bucket', () => {
    const grown: ReleasePredicateBaseline = {
      pending: [...BASELINE.pending, 'new-one'],
      noSingleRemedy: [...BASELINE.noSingleRemedy, 'bare'],
      remedyEdges: [...BASELINE.remedyEdges, { entry: 'e', from: 'tree open', to: 'run discard' }],
      cycles: [...BASELINE.cycles, { verbs: ['a', 'b'], reason: 'r' }],
    }
    const violations = baselineGrowth(grown, BASELINE)
    expect(violations).toHaveLength(4)
    expect(violations.join('\n')).toContain('pending: new-one')
    expect(violations.join('\n')).toContain('no single remedy: bare')
    expect(violations.join('\n')).toContain('remedy edge: e: tree open -> run discard')
    expect(violations.join('\n')).toContain('cycle: a -> b -> a')
  })

  test('a shrunk or equal baseline passes', () => {
    expect(baselineGrowth({ ...BASELINE, pending: [] }, BASELINE)).toEqual([])
    expect(baselineGrowth(BASELINE, BASELINE)).toEqual([])
  })
})

describe('baselineSchema', () => {
  test('a baseline missing a bucket is refused', () => {
    const { cycles: _cycles, ...missing } = BASELINE
    expect(baselineSchema.safeParse(missing).success).toBe(false)
    expect(baselineSchema.safeParse(BASELINE).success).toBe(true)
  })
})
