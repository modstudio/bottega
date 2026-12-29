import { expect, test } from 'bun:test'
import { decideCanonExactCopy } from './canon-exact-copy.ts'
import type { HydrationPlan } from './canon-hydrate.ts'

const branch = 'DEV-3095-canon-mirror'
const entry = { path: 'AGENTS.md', mode: '100644' }
const noDrift: HydrationPlan = { writes: [], links: [], deletes: [] }
const plan = { ...noDrift, writes: [{ path: entry.path, body: 'Stored rules.\n' }] }
const exact = {
  branches: [branch],
  branch,
  projectRowCount: 1,
  plan,
  changed: [entry] as readonly (typeof entry)[],
  merged: [entry] as readonly (typeof entry)[],
  mergedPlan: noDrift,
}

test('admits the exact recorded publication', () => {
  expect(decideCanonExactCopy(exact)).toEqual({ exact: true })
})

test.each([
  [{ changed: [entry, { path: 'other.txt', mode: '100644' }] }, 'unexpected changed path'],
  [{ mergedPlan: plan }, 'merge result differs'],
  [{ plan: { ...plan, deletes: ['old/AGENTS.md'] } }, 'missing hydration path'],
  [{ changed: [{ ...entry, mode: '100755' }] }, 'unsupported mode'],
  [{ merged: [{ ...entry, mode: '100755' }] }, 'unsupported mode'],
  [{ changed: [] }, 'changes no paths'],
  [{ branches: [] }, 'not recorded'],
  [{ branch: 'other' }, 'branch does not match'],
  [{ projectRowCount: 0, plan: { ...noDrift, deletes: [entry.path] } }, 'holds no project canon'],
] satisfies [Partial<typeof exact>, string][])('refuses a publication with %j', (facts, reason) => {
  expect(decideCanonExactCopy({ ...exact, ...facts })).toEqual({
    exact: false,
    reason: expect.stringContaining(reason),
  })
})

test('unreadable canon cannot be proven', () => {
  expect(decideCanonExactCopy({ problem: 'could not read authoritative canon' })).toEqual({
    exact: false,
    reason: 'could not read authoritative canon',
  })
})
