import { describe, expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import {
  measureProofSites,
  type ProofSite,
  readProofSites,
  readSiteFiles,
} from './measure-proof-sites.ts'

const site = (over: Partial<ProofSite>): ProofSite => ({
  id: 'a-site',
  file: 'a.ts',
  symbol: 'thing',
  shape: 'vacuous-truth',
  status: 'pending',
  note: 'n',
  ...over,
})

describe('measureProofSites', () => {
  test('counts the total, the pending sites and each shape', () => {
    const result = measureProofSites(
      [
        site({ id: 'one' }),
        site({ id: 'two', shape: 'notice-not-refusal' }),
        site({ id: 'three', status: 'registered' }),
      ],
      { 'a.ts': 'function thing() {}' },
    )
    expect(result.total).toBe(3)
    expect(result.pending).toBe(2)
    expect(result.perShape).toEqual({
      'existence-as-relevance': 0,
      'notice-not-refusal': 1,
      'vacuous-truth': 2,
      'unreadable-as-empty': 0,
    })
    expect(result.broken).toEqual([])
  })

  test('names an entry whose file is missing', () => {
    const result = measureProofSites([site({ id: 'gone', file: 'gone.ts' })], { 'gone.ts': null })
    expect(result.entries).toEqual([{ id: 'gone', fileExists: false, symbolFound: false }])
    expect(result.broken).toEqual(['gone: file gone.ts is missing'])
  })

  test('names an entry whose symbol is not in its file', () => {
    const result = measureProofSites([site({ id: 'moved' })], { 'a.ts': 'function other() {}' })
    expect(result.entries).toEqual([{ id: 'moved', fileExists: true, symbolFound: false }])
    expect(result.broken).toEqual(['moved: symbol thing is not in a.ts'])
  })
})

describe('symbol matching', () => {
  test('a longer identifier containing the symbol does not count as found', () => {
    const site = {
      id: 'x',
      file: 'a.ts',
      symbol: 'floorIsMet',
      shape: 'vacuous-truth',
      status: 'pending',
      note: 'n',
    } as const
    expect(
      measureProofSites([site], { 'a.ts': 'function floorIsMetLater() {}' }).broken,
    ).toHaveLength(1)
    expect(measureProofSites([site], { 'a.ts': 'function floorIsMet() {}' }).broken).toEqual([])
  })
})

describe('committed proof sites', () => {
  test('parse and every entry resolves to a file and symbol', () => {
    const root = fileURLToPath(new URL('..', import.meta.url))
    const sites = readProofSites(root)
    const result = measureProofSites(sites, readSiteFiles(root, sites))
    expect(result.broken).toEqual([])
    expect(new Set(sites.map((s) => s.id)).size).toBe(sites.length)
    expect(result.total).toBeGreaterThan(0)
    expect(result.pending).toBe(sites.filter((s) => s.status === 'pending').length)
  })
})
