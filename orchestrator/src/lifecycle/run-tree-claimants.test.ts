import { describe, expect, test } from 'bun:test'
import { claimedTreeDecision } from './run-tree-claimants.ts'

const terminal = (runId: string, lifecycle = true) => ({
  runId,
  state: 'terminal' as const,
  lifecycle,
})
const live = (runId: string) => ({ runId, state: 'live' as const, lifecycle: true })

describe('claimed tree decision', () => {
  test('two terminal claimants release once whichever is closing, clearing the other', () => {
    const claimants = [terminal('a'), terminal('b')]
    expect(
      claimedTreeDecision({ claimants, namers: [], passesCursor: false, closingRunId: null }),
    ).toEqual({
      kind: 'release',
      ownerRunId: 'a',
      clearRunIds: ['b'],
    })
    expect(
      claimedTreeDecision({ claimants, namers: [], passesCursor: false, closingRunId: 'b' }),
    ).toEqual({
      kind: 'release',
      ownerRunId: 'b',
      clearRunIds: ['a'],
    })
  })

  test('an ordinary run never owns the release, though it is cleared with the rest', () => {
    expect(
      claimedTreeDecision({
        claimants: [terminal('ordinary', false), terminal('lifecycle')],
        namers: [],
        passesCursor: false,
        closingRunId: null,
      }),
    ).toEqual({ kind: 'release', ownerRunId: 'lifecycle', clearRunIds: ['ordinary'] })
  })

  test('a live claimant holds the tree and the decision names it', () => {
    const result = claimedTreeDecision({
      claimants: [terminal('a'), live('b')],
      namers: [],
      passesCursor: false,
      closingRunId: 'a',
    })
    expect(result).toMatchObject({ kind: 'hold', decision: { kind: 'keep', cause: 'live-run' } })
    if (result.kind === 'hold' && result.decision.kind === 'keep')
      expect(result.decision.reason).toContain('run b is live')
  })

  test('an open cursor holds a tree whose claimants are all terminal', () => {
    const result = claimedTreeDecision({
      claimants: [terminal('a'), terminal('b')],
      namers: [
        { kind: 'cursor', number: 7, workflow: 'ship-task', project: 'p', reference: '--cursor 7' },
      ],
      passesCursor: false,
      closingRunId: null,
    })
    expect(result).toMatchObject({ kind: 'hold', decision: { cause: 'cursor-names-tree' } })
  })
})
