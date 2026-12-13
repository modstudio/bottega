import { expect, test } from 'bun:test'
import { selectReleaseEvidence } from './release-lineage-evidence.ts'

test('a deploy from another machine is seen through hosted lastGood with an empty local ledger', async () => {
  const result = await selectReleaseEvidence({
    live: async () => ({ error: 'probe unavailable' }),
    hosted: async () => ({ commit: 'hosted-commit' }),
    local: () => ({ commit: null }),
  })
  expect(result).toEqual({ source: 'hosted', commit: 'hosted-commit' })
})
