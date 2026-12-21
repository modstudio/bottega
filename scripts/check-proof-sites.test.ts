import { expect, test } from 'bun:test'
import { emptyCatchLines, proofSitesVerdict } from './check-proof-sites.ts'
import type { ProofSite } from './measure-proof-sites.ts'

const migrated: ProofSite = {
  id: 'a-site',
  file: 'a.ts',
  symbol: 'thing',
  shape: 'vacuous-truth',
  status: 'migrated',
  note: 'n',
  proof: { file: 'a.test.ts', test: 'refuses missing input' },
}
const files = {
  'a.ts': 'export function thing() {}',
  'a.test.ts': "test('refuses missing input', () => {})",
}
const verdict = (over: Partial<Parameters<typeof proofSitesVerdict>[0]> = {}) =>
  proofSitesVerdict({ sites: [migrated], fileText: files, baseline: 0, ...over })

test('proves a migrated site whose file, symbol and named test exist', () => {
  expect(verdict().exit).toBe(0)
})

test('refuses a registered site whose symbol is missing from its file', () => {
  const result = verdict({ fileText: { ...files, 'a.ts': 'export function other() {}' } })
  expect(result.exit).toBe(1)
  expect(result.message).toContain('symbol thing is not in a.ts')
})

test('refuses a registered site whose file is missing', () => {
  const result = verdict({ fileText: { ...files, 'a.ts': null } })
  expect(result.exit).toBe(1)
  expect(result.message).toContain('file a.ts is missing')
})

test('refuses a migrated site that names no proof', () => {
  const { proof: _proof, ...bare } = migrated
  const result = verdict({ sites: [bare] })
  expect(result.exit).toBe(1)
  expect(result.message).toContain('names no proof')
})

test('refuses a migrated site whose proof file is missing', () => {
  const result = verdict({ fileText: { ...files, 'a.test.ts': null } })
  expect(result.exit).toBe(1)
  expect(result.message).toContain('proof file a.test.ts is missing')
})

test('refuses a migrated site whose named test title is not in its proof file', () => {
  const result = verdict({ fileText: { ...files, 'a.test.ts': "test('renamed', () => {})" } })
  expect(result.exit).toBe(1)
  expect(result.message).toContain('"refuses missing input" is not in a.test.ts')
})

test('refuses a pending count above the baseline', () => {
  const pending: ProofSite = { ...migrated, id: 'p-site', status: 'pending', proof: undefined }
  const result = verdict({ sites: [migrated, pending] })
  expect(result.exit).toBe(1)
  expect(result.message).toContain('1 pending proof sites, baseline allows 0')
})

test('refuses a pending count below the baseline until the baseline is lowered', () => {
  const result = verdict({ baseline: 2 })
  expect(result.exit).toBe(1)
  expect(result.message).toContain('fell from 2 to 0')
})

test('refuses a registered file whose catch returns an empty value', () => {
  const result = verdict({
    fileText: { ...files, 'a.ts': 'export function thing() { try { f() } catch { return [] } }' },
  })
  expect(result.exit).toBe(1)
  expect(result.message).toContain('a.ts:1: a catch returns an empty value')
})

test('does not scan the proof file for catch clauses', () => {
  const result = verdict({
    fileText: {
      ...files,
      'a.test.ts': "test('refuses missing input', () => { try {} catch { return null } })",
    },
  })
  expect(result.exit).toBe(0)
})

const scan = (text: string) => emptyCatchLines('f.ts', text)

test('flags a catch clause returning an empty array, object, null or undefined or nothing', () => {
  for (const empty of ['[]', '{}', 'null', 'undefined', '']) {
    expect(scan(`function f() {\n  try { g() } catch (e) { return ${empty} }\n}`)).toEqual([
      'f.ts:2',
    ])
  }
})

test('flags a catch callback returning an empty value, as an expression or a block', () => {
  expect(scan('const a = g().catch(() => [])')).toEqual(['f.ts:1'])
  expect(scan('const a = g().catch(() => null)')).toEqual(['f.ts:1'])
  expect(scan('const a = g().catch(function () { return {} })')).toEqual(['f.ts:1'])
})

test('leaves a catch that returns a non-empty value, throws or rethrows alone', () => {
  expect(scan('try { g() } catch { return [1] }')).toEqual([])
  expect(scan('try { g() } catch (e) { throw e }')).toEqual([])
  expect(scan('const a = g().catch((e) => ({ error: e }))')).toEqual([])
  expect(scan('const a = g().then(() => [])')).toEqual([])
})

test('ignores an empty return inside a function nested in a catch', () => {
  expect(scan('try { g() } catch { const f = () => { return [] }; return f }')).toEqual([])
})

test('accepts a catch with a proof-site-allow comment on the line above', () => {
  expect(
    scan(
      'try { g() }\n// proof-site-allow: callers read null as unreadable\ncatch { return null }',
    ),
  ).toEqual([])
  expect(scan('try { g() }\n// an ordinary comment\ncatch { return null }')).toEqual(['f.ts:3'])
})

test('refuses a proof title that only appears in a comment or a string, not as a declared test', () => {
  const result = verdict({
    fileText: {
      ...files,
      'a.test.ts': "// refuses missing input\nconst title = 'refuses missing input'",
    },
  })
  expect(result.exit).toBe(1)
  expect(result.message).toContain('refuses missing input')
})

test('finds a Python proof by its def name and refuses a mention in a comment', () => {
  const py = { ...migrated, proof: { file: 'a_test.py', test: 'test_refuses' } }
  const base = {
    sites: [py],
    fileText: { ...files, 'a_test.py': 'def test_refuses():\n    pass' },
    baseline: 0,
  }
  expect(proofSitesVerdict(base).exit).toBe(0)
  expect(
    proofSitesVerdict({ ...base, fileText: { ...base.fileText, 'a_test.py': '# test_refuses' } })
      .exit,
  ).toBe(1)
})
