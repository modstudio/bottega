import { expect, test } from 'bun:test'
import type { HostedBoardReachReceipt } from '../record/record-board-contract.ts'
import { bucketBoardReachAck, renderBoardReachAck } from './board-reach-ack.ts'

const receipt = (
  id: string,
  overrides: Partial<HostedBoardReachReceipt> = {},
): HostedBoardReachReceipt => ({
  id,
  messageId: `message-${id}`,
  kind: 'reply',
  purpose: 'information',
  authorSession: 'author',
  readerSession: 'reader',
  readerMachine: 'machine-a',
  postedAt: '2026-12-09T12:00:00.000Z',
  sessionStartedAt: '2026-12-09T11:00:00.000Z',
  deliveredAt: '2026-12-09T12:00:05.000Z',
  acknowledgedAt: '2026-12-09T12:00:30.000Z',
  ...overrides,
})

const empty = {
  within1Minute: 0,
  from1To2Minutes: 0,
  from2To10Minutes: 0,
  from10To60Minutes: 0,
  over1Hour: 0,
  notAcknowledged: 0,
}

test('acknowledgement buckets by post-to-ack seconds per reader machine and excludes standing and own', () => {
  const result = bucketBoardReachAck([
    receipt('within'),
    receipt('edge-60', { acknowledgedAt: '2026-12-09T12:01:00.000Z' }),
    receipt('one-two', { acknowledgedAt: '2026-12-09T12:02:00.000Z', readerMachine: 'machine-b' }),
    receipt('two-ten', { acknowledgedAt: '2026-12-09T12:10:00.000Z', readerMachine: 'machine-b' }),
    receipt('ten-sixty', {
      acknowledgedAt: '2026-12-09T12:10:01.000Z',
      readerMachine: 'machine-b',
    }),
    receipt('over-hour', { acknowledgedAt: '2026-12-09T13:00:01.000Z', readerMachine: null }),
    receipt('pending', { acknowledgedAt: null }),
    receipt('own', { authorSession: 'reader' }),
    receipt('standing', { purpose: 'standing' }),
  ])
  expect(result).toEqual({
    receipts: 7,
    excludedStanding: 1,
    excludedOwn: 1,
    byMachine: {
      'machine-a': { ...empty, within1Minute: 2, notAcknowledged: 1 },
      'machine-b': { ...empty, from1To2Minutes: 1, from2To10Minutes: 1, from10To60Minutes: 1 },
      unknown: { ...empty, over1Hour: 1 },
    },
  })
})

test('acknowledgement seconds start at the later of the post time and the session start', () => {
  const result = bucketBoardReachAck([
    receipt('late-session', {
      sessionStartedAt: '2026-12-09T12:30:00.000Z',
      acknowledgedAt: '2026-12-09T12:30:20.000Z',
    }),
  ])
  expect(result.byMachine['machine-a']).toEqual({ ...empty, within1Minute: 1 })
})

test('acknowledgement render names the section and each machine', () => {
  const lines = renderBoardReachAck(
    bucketBoardReachAck([receipt('a'), receipt('b', { acknowledgedAt: null })]),
  )
  expect(lines).toEqual([
    'Time to acknowledgement:',
    'Receipts measured: 2; excluded standing: 0; excluded reader-owned: 0',
    'By reader machine:',
    'machine-a: <=1 min 1, 1-2 min 0, 2-10 min 0, 10-60 min 0, >1 h 0, not acknowledged 1',
  ])
})

test('a receipt from a record server that omits acknowledgedAt counts as not acknowledged', () => {
  const { acknowledgedAt: _omitted, ...older } = receipt('older')
  const result = bucketBoardReachAck([older as HostedBoardReachReceipt])
  expect(result.byMachine['machine-a']).toEqual({ ...empty, notAcknowledged: 1 })
})
