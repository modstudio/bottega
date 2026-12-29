import { describe, expect, test } from 'bun:test'
import {
  CLOSE_OUT_INTENTS,
  closeOutIntentAuthority,
  decideTreeKeep,
  heldTreeText,
  type TreeNamer,
} from './tree-keep-decision.ts'

const cursor: TreeNamer = {
  kind: 'cursor',
  number: 1003,
  workflow: 'ship-task',
  project: 'segnavia',
  reference: ' --cursor 1003 --project segnavia',
}
const liveRun: TreeNamer = { kind: 'live-run', recordId: 'run-record-id' }
const lease: TreeNamer = { kind: 'issue-lease', key: 'DEV-3083', process: 'pid 123' }

describe('tree keep decision', () => {
  for (const intent of CLOSE_OUT_INTENTS) {
    test(`${intent} proceeds without a namer and classifies either namer kind`, () => {
      expect(decideTreeKeep({ intent, namers: [] })).toEqual({ action: 'proceed' })
      const action =
        intent === 'operator-removal' || intent === 'failed-provision' ? 'proceed-named' : 'hold'
      expect(decideTreeKeep({ intent, namers: [cursor] })).toEqual({ action, namers: [cursor] })
      expect(decideTreeKeep({ intent, namers: [liveRun] })).toEqual({
        action,
        namers: [liveRun],
      })
    })

    test(`${intent} has an explicit authority classification`, () => {
      expect(closeOutIntentAuthority(intent)).toEqual(
        intent === 'operator-removal' || intent === 'failed-provision'
          ? {
              namedTree: 'proceed',
              issueLease: intent === 'failed-provision' ? 'proceed' : 'hold',
              explicitTreeRemoval: true,
            }
          : intent === 'landed'
            ? { namedTree: 'landed', issueLease: 'hold', explicitTreeRemoval: true }
            : { namedTree: 'hold', issueLease: 'hold', explicitTreeRemoval: false },
      )
    })
  }

  test.each(['operator-removal', 'landed'] as const)(
    '%s reports the lease when it would pass a cursor',
    (intent) => {
      const decision = decideTreeKeep({ intent, namers: [cursor, lease], landed: true })
      expect(decision).toEqual({ action: 'hold', namers: [lease] })
      if (decision.action !== 'hold') throw new Error('expected a tree hold')
      expect(heldTreeText(decision.namers, 'run-owner')).toContain(
        'issue DEV-3083 is held by pid 123',
      )
    },
  )

  test.each([false, null, undefined])('landed=%s holds a named tree', (landed) => {
    expect(decideTreeKeep({ intent: 'landed', namers: [cursor], landed })).toEqual({
      action: 'hold',
      namers: [cursor],
    })
  })

  test('landed=true proceeds on a named tree', () => {
    expect(decideTreeKeep({ intent: 'landed', namers: [cursor], landed: true })).toEqual({
      action: 'proceed-named',
      namers: [cursor],
    })
  })
})

describe('held tree text', () => {
  test('a cursor hold reports its reason then the cursor-clearing remedy, never a release verb', () => {
    const text = heldTreeText([cursor], 'run-a')
    expect(text).toContain(
      'ship-task workflow cursor 1003 names this tree; run run-a owns this tree',
    )
    expect(text).toContain('workflow next --cursor 1003 --project segnavia')
    expect(text).not.toContain('run close-out')
  })

  test('a live-run hold reports the run-clearing remedy and an extra fact follows the reason', () => {
    const text = heldTreeText([liveRun], 'run-a', ' and landing could not be established: x')
    expect(text).toContain('run run-record-id is live on this tree')
    expect(text).toContain('and landing could not be established: x; wait for run run-record-id')
  })
})
