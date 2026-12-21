import { describe, expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import {
  measureReleasePredicates,
  type ReleasePredicate,
  readPredicateFiles,
  readReleasePredicates,
} from './measure-release-predicates.ts'

const predicate = (over: Partial<ReleasePredicate>): ReleasePredicate => ({
  id: 'a-predicate',
  file: 'a.ts',
  symbol: 'thing',
  verb: null,
  question: 'q',
  holders: [],
  remedyVerb: null,
  status: 'pending',
  ...over,
})

const FILES = { 'a.ts': 'function thing() {}' }

const edge = (id: string, verb: string, remedyVerb: string) => predicate({ id, verb, remedyVerb })

describe('measureReleasePredicates', () => {
  test('counts the total, the pending predicates and each holder kind once per predicate', () => {
    const result = measureReleasePredicates(
      [
        predicate({ id: 'one', holders: ['cwd', 'process'] }),
        predicate({ id: 'two', holders: ['cwd', 'cwd'] }),
        predicate({ id: 'three', holders: [] }),
      ],
      FILES,
    )
    expect(result.total).toBe(3)
    expect(result.pending).toBe(3)
    expect(result.perHolder.cwd).toBe(2)
    expect(result.perHolder.process).toBe(1)
    expect(result.perHolder.lease).toBe(0)
    expect(result.broken).toEqual([])
  })

  test('names a predicate whose file is missing', () => {
    const result = measureReleasePredicates([predicate({ id: 'gone', file: 'nope.ts' })], FILES)
    expect(result.broken).toEqual(['gone: file nope.ts is missing'])
  })

  test('names a predicate whose symbol is not in its file, and not a longer identifier containing it', () => {
    const result = measureReleasePredicates(
      [predicate({ id: 'lost', symbol: 'other' }), predicate({ id: 'part', symbol: 'thin' })],
      FILES,
    )
    expect(result.broken).toEqual([
      'lost: symbol other is not in a.ts',
      'part: symbol thin is not in a.ts',
    ])
  })

  test('names an id registered twice', () => {
    const result = measureReleasePredicates([predicate({}), predicate({})], FILES)
    expect(result.broken).toEqual(['a-predicate: id is registered more than once'])
  })

  test('groups predicates that share a verb pair into one edge and leaves out verbless ones', () => {
    const result = measureReleasePredicates(
      [
        edge('one', 'tree open', 'tree remove'),
        edge('two', 'tree open', 'tree remove'),
        predicate({ id: 'loose', verb: null, remedyVerb: 'tree remove' }),
        predicate({ id: 'silent', verb: 'tree open', remedyVerb: null }),
      ],
      FILES,
    )
    expect(result.edges).toEqual([{ from: 'tree open', to: 'tree remove', ids: ['one', 'two'] }])
    expect(result.unattributed).toEqual(['loose'])
  })

  test('finds a two-verb cycle with the predicate ids on each edge', () => {
    const result = measureReleasePredicates(
      [
        edge('open-names', 'tree open', 'run close-out'),
        edge('close-names', 'run close-out', 'tree open'),
      ],
      FILES,
    )
    expect(result.cycles).toEqual([
      [
        { from: 'run close-out', to: 'tree open', ids: ['close-names'] },
        { from: 'tree open', to: 'run close-out', ids: ['open-names'] },
      ],
    ])
  })

  test('finds a three-verb cycle exactly once', () => {
    const result = measureReleasePredicates(
      [edge('ab', 'a', 'b'), edge('bc', 'b', 'c'), edge('ca', 'c', 'a')],
      FILES,
    )
    expect(result.cycles).toHaveLength(1)
    expect(result.cycles[0]?.map((e) => e.from)).toEqual(['a', 'b', 'c'])
  })

  test('finds no cycle in a chain, and ignores a verb that names itself', () => {
    const result = measureReleasePredicates(
      [edge('ab', 'a', 'b'), edge('bc', 'b', 'c'), edge('self', 'c', 'c')],
      FILES,
    )
    expect(result.cycles).toEqual([])
    expect(result.edges.map((e) => `${e.from}>${e.to}`)).toEqual(['a>b', 'b>c'])
    expect(result.selfRemedies).toEqual([{ verb: 'c', ids: ['self'] }])
  })
})

describe('committed release predicates', () => {
  test('every registered entry parses and resolves to a real file and symbol, and the open/close-out cycle is present', () => {
    const root = fileURLToPath(new URL('..', import.meta.url))
    const predicates = readReleasePredicates(root)
    const result = measureReleasePredicates(predicates, readPredicateFiles(root, predicates))
    expect(result.broken).toEqual([])
    expect(result.total).toBeGreaterThan(0)
    expect(
      result.cycles.some((cycle) => {
        const verbs = cycle.map((e) => e.from)
        return verbs.length === 2 && verbs.includes('tree open') && verbs.includes('run close-out')
      }),
    ).toBe(true)
  })
})
