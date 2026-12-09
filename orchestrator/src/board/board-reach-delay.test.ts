import { expect, test } from 'bun:test'
import type { HostedBoardReachReceipt } from '../record/record-board-contract.ts'
import { bucketBoardReachDelay } from './board-reach-delay.ts'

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
  deliveredAt: '2026-12-09T12:00:30.000Z',
  ...overrides,
})

test('board reach delay buckets hosted receipts and excludes own and standing messages', () => {
  const result = bucketBoardReachDelay([
    receipt('within'),
    receipt('one-ten', { deliveredAt: '2026-12-09T12:01:01.000Z' }),
    receipt('ten-sixty', { deliveredAt: '2026-12-09T12:10:01.000Z' }),
    receipt('over-hour', { deliveredAt: '2026-12-09T13:00:01.000Z' }),
    receipt('undelivered', { deliveredAt: null, readerMachine: null, kind: 'notice' }),
    receipt('own', { authorSession: 'reader' }),
    receipt('standing', { purpose: 'standing' }),
  ])

  expect(result).toEqual({
    receipts: 5,
    excludedStanding: 1,
    excludedOwn: 1,
    byKind: {
      notice: {
        within1Minute: 0,
        from1To10Minutes: 0,
        from10To60Minutes: 0,
        over1Hour: 0,
        undelivered: 1,
      },
      reply: {
        within1Minute: 1,
        from1To10Minutes: 1,
        from10To60Minutes: 1,
        over1Hour: 1,
        undelivered: 0,
      },
    },
    byMachine: {
      'machine-a': {
        within1Minute: 1,
        from1To10Minutes: 1,
        from10To60Minutes: 1,
        over1Hour: 1,
        undelivered: 0,
      },
      unknown: {
        within1Minute: 0,
        from1To10Minutes: 0,
        from10To60Minutes: 0,
        over1Hour: 0,
        undelivered: 1,
      },
    },
  })
})

test('board reach delay starts at the reader session when it is later than posting', () => {
  const result = bucketBoardReachDelay([
    receipt('later-session', {
      postedAt: '2026-12-09T10:00:00.000Z',
      sessionStartedAt: '2026-12-09T11:59:30.000Z',
      deliveredAt: '2026-12-09T12:00:01.000Z',
    }),
  ])
  expect(result.byKind.reply?.within1Minute).toBe(1)
  expect(result.byKind.reply?.over1Hour).toBe(0)
})

test.each([
  [60, 'within1Minute'],
  [61, 'from1To10Minutes'],
  [600, 'from1To10Minutes'],
  [601, 'from10To60Minutes'],
  [3_600, 'from10To60Minutes'],
  [3_601, 'over1Hour'],
] as const)('board reach delay assigns %i seconds to %s', (seconds, expectedBucket) => {
  const deliveredAt = new Date(Date.parse('2026-12-09T12:00:00.000Z') + seconds * 1_000)
  const result = bucketBoardReachDelay([
    receipt(`boundary-${seconds}`, { deliveredAt: deliveredAt.toISOString() }),
  ])

  expect(result.byKind.reply?.[expectedBucket]).toBe(1)
})
