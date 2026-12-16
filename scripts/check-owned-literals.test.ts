import { describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  baselineFor,
  baselineGrowth,
  discoverSources,
  mayImport,
  type OwnedLiteralBaseline,
  ownedLiteralFindings,
  ownedLiteralViolations,
  unexemptedFindings,
} from './check-owned-literals'

const OWNER = {
  path: 'shared/owner.ts',
  text: "export const HOSTED_THING_TABLE = 'hub_thing_table'\n",
}
const SPELLER = { path: 'hub/src/speller.ts', text: "const t = 'hub_thing_table'\n" }
const EMPTY: OwnedLiteralBaseline = { entries: [] }

describe('owned literals', () => {
  test('a second spelling fails with a message naming the owner', () => {
    const findings = ownedLiteralFindings([OWNER, SPELLER])
    const violations = ownedLiteralViolations(findings, EMPTY, [])
    expect(violations).toHaveLength(1)
    expect(violations[0]).toContain('hub/src/speller.ts:1')
    expect(violations[0]).toContain('HOSTED_THING_TABLE in shared/owner.ts')
  })

  test('a baseline entry passes, and a new occurrence beyond it fails', () => {
    const findings = ownedLiteralFindings([OWNER, SPELLER])
    const baseline = baselineFor(findings)
    expect(ownedLiteralViolations(findings, baseline, [])).toEqual([])
    const twice = ownedLiteralFindings([
      OWNER,
      { path: SPELLER.path, text: `${SPELLER.text}const u = "hub_thing_table"\n` },
    ])
    expect(ownedLiteralViolations(twice, baseline, [])).toHaveLength(1)
  })

  test('a stale baseline entry fails', () => {
    const baseline = baselineFor(ownedLiteralFindings([OWNER, SPELLER]))
    const violations = ownedLiteralViolations(ownedLiteralFindings([OWNER]), baseline, [])
    expect(violations).toHaveLength(1)
    expect(violations[0]).toContain('only shrinks')
  })

  test('the owner file, short literals, comments, imports and non-owners are not findings', () => {
    const short = { path: 'shared/short.ts', text: "export const SHORT_NAME = 'tiny'\n" }
    const lower = { path: 'shared/lower.ts', text: "export const lowerName = 'lower_case_value'\n" }
    const sources = [
      { path: OWNER.path, text: `${OWNER.text}const again = 'hub_thing_table'\n` },
      short,
      lower,
      {
        path: 'hub/src/other.ts',
        text: "// 'hub_thing_table'\nimport x from 'hub_thing_table'\nconst a = 'tiny'\nconst b = 'lower_case_value'\n",
      },
    ]
    expect(ownedLiteralFindings(sources)).toEqual([])
  })

  test('a duplicate owner is a finding against the first owner', () => {
    const second = { path: 'z/second.ts', text: "export const OTHER_TABLE = 'hub_thing_table'\n" }
    const findings = ownedLiteralFindings([OWNER, second])
    expect(findings.map((f) => `${f.path} ${f.owner.name}`)).toEqual([
      'z/second.ts HOSTED_THING_TABLE',
    ])
  })

  test('a path or literal exemption removes findings, and a stale exemption fails', () => {
    const findings = ownedLiteralFindings([OWNER, SPELLER])
    const byPath = [{ path: 'hub/src/*', reason: 'why' }]
    const byLiteral = [{ literal: 'hub_thing_table', reason: 'why' }]
    for (const exemptions of [byPath, byLiteral]) {
      expect(unexemptedFindings(findings, exemptions)).toEqual([])
      expect(ownedLiteralViolations(findings, EMPTY, exemptions)).toEqual([])
    }
    expect(
      unexemptedFindings(findings, [{ path: 'hub/src/other.ts', reason: 'why' }]),
    ).toHaveLength(1)
    const stale = ownedLiteralViolations(ownedLiteralFindings([OWNER]), EMPTY, byPath)
    expect(stale).toHaveLength(1)
    expect(stale[0]).toContain('matches no finding')
  })

  test('a lowercase word is not an owner literal', () => {
    const word = {
      path: 'shared/word.ts',
      text: "export const SUBSCRIPTION_NAME = 'subscription'\n",
    }
    const user = { path: 'hub/src/user.ts', text: "const s = 'subscription'\n" }
    expect(ownedLiteralFindings([word, user])).toEqual([])
  })

  test('a parenthesized initializer is still an owner', () => {
    const paren = {
      path: 'shared/paren.ts',
      text: "export const PAREN_OWNER = ('literal-value')\n",
    }
    const user = { path: 'hub/src/user.ts', text: "const s = 'literal-value'\n" }
    expect(ownedLiteralFindings([paren, user]).map((f) => f.owner.name)).toEqual(['PAREN_OWNER'])
  })

  test('a speller that may not import the owner is told to move it to shared', () => {
    const hubOwner = { path: 'hub/src/owner.ts', text: OWNER.text }
    const sharedUser = { path: 'shared/user.ts', text: SPELLER.text }
    const [message] = ownedLiteralViolations(
      ownedLiteralFindings([hubOwner, sharedUser]),
      EMPTY,
      [],
    )
    expect(message).toContain('shared/user.ts may not import hub/src/owner.ts')
    expect(message).toContain('move the constant to shared/ and import it from there')
    expect(mayImport('orchestrator/src/a.ts', 'hub/src/b.ts')).toBe(false)
    expect(mayImport('hub/src/a.ts', 'shared/b.ts')).toBe(true)
    expect(mayImport('hub/src/a.ts', 'hub/src/b.ts')).toBe(true)
    expect(mayImport('shared/a.ts', 'hub/src/b.ts')).toBe(false)
    expect(mayImport('scripts/a.ts', 'hub/src/b.ts')).toBe(true)
  })

  test('a candidate entry absent from or above the base baseline fails', () => {
    const entry = { file: 'hub/src/a.ts', literal: 'x'.repeat(12), owner: 'N in shared/n.ts' }
    const base = { entries: [{ ...entry, count: 1 }] }
    expect(baselineGrowth(base, base)).toEqual([])
    expect(baselineGrowth({ entries: [] }, base)).toEqual([])
    expect(baselineGrowth({ entries: [{ ...entry, count: 2 }] }, base)).toHaveLength(1)
    expect(baselineGrowth(base, { entries: [] })).toHaveLength(1)
  })

  test('discovery scans production sources and skips test files and test directories', () => {
    const base = mkdtempSync(join(tmpdir(), 'owned-literals-'))
    try {
      for (const path of [
        'orchestrator/src/prod.ts',
        'orchestrator/src/prod.test.ts',
        'orchestrator/test/helper.ts',
        'hub/scripts/test-support.ts',
      ]) {
        mkdirSync(dirname(join(base, path)), { recursive: true })
        writeFileSync(join(base, path), 'export const X = 1\n')
      }
      expect(discoverSources(base).map((source) => source.path)).toEqual([
        'orchestrator/src/prod.ts',
      ])
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })
})
