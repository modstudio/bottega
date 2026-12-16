import { expect, test } from 'bun:test'
import { LiveClaimRemovalError } from './change-tree-teardown.ts'
import { assertPlainRemovalHasNoLiveClaim, changeTreeProjects } from './reconciler-adapter.ts'

test('plain removal guard rejects the last fresh decision when it contains a live claim', () => {
  expect(() =>
    assertPlainRemovalHasNoLiveClaim({
      kind: 'keep',
      reason: 'live claim: attempt run-1',
      remedy: 'the machine reconciler will retry after the named holder exits',
    }),
  ).toThrow(LiveClaimRemovalError)
  expect(() => assertPlainRemovalHasNoLiveClaim({ kind: 'release' })).not.toThrow()
})

test('#2088 reconciler discovery includes a retired project and uses its recorded path', () => {
  const retired = { name: 'retired', path: '/retired/project' }
  expect(changeTreeProjects([{ name: 'active', path: '/active/project' }], [retired])).toContain(
    retired,
  )
})
