import { describe, expect, test } from 'bun:test'
import {
  baselineFor,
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
})
