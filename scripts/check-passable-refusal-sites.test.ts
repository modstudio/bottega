import { expect, test } from 'bun:test'
import {
  passableRefusalBaselineGrowth,
  passableRefusalSiteFailures,
} from './check-passable-refusal-sites.ts'

const policy = (codes: string[]) =>
  `const NON_HOOK_PASSABLE_CODES = [${codes.map((code) => `'${code}'`).join(', ')}] as const`

test('reports a passable code with no pass site', () => {
  expect(passableRefusalSiteFailures(policy(['example.unpassed']), [], [])).toEqual([
    expect.stringContaining('example.unpassed: passable refusal has no production pass site'),
  ])
})

test('accepts a code reached through one relative import hop', () => {
  expect(
    passableRefusalSiteFailures(
      policy(['example.reached']),
      [
        {
          file: 'orchestrator/src/example/site.ts',
          text: "import { CODE } from './codes.ts'; passRefusal(CODE, subject)",
        },
        {
          file: 'orchestrator/src/example/codes.ts',
          text: "export const CODE = 'example.reached'",
        },
      ],
      [],
    ),
  ).toEqual([])
})

test('reports a baseline entry once its pass site is reached', () => {
  expect(
    passableRefusalSiteFailures(
      policy(['example.reached']),
      [
        {
          file: 'orchestrator/src/example/site.ts',
          text: "passRefusal('example.reached', subject)",
        },
      ],
      ['example.reached'],
    ),
  ).toEqual([expect.stringContaining('stale passable-refusal-site baseline entry')])
})

test('the baseline may only shrink against the base revision', () => {
  expect(passableRefusalBaselineGrowth(['old.code', 'new.code'], ['old.code'])).toEqual([
    expect.stringContaining('new.code'),
  ])
})
