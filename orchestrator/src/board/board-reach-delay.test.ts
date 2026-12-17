import { expect, test } from 'bun:test'
import type { HostedBoardReachReceipt } from '../record/record-board-contract.ts'
import { bucketBoardReachDelay, bucketBoardReachPushDelay } from './board-reach-delay.ts'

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
  acknowledgedAt: null,
  ...overrides,
})

test('board reach delay buckets hosted receipts and excludes own and standing messages', () => {
  const result = bucketBoardReachDelay([
    receipt('within'),
    receipt('one-two', { deliveredAt: '2026-12-09T12:02:00.000Z' }),
    receipt('two-ten', { deliveredAt: '2026-12-09T12:02:01.000Z' }),
    receipt('ten-sixty', { deliveredAt: '2026-12-09T12:10:01.000Z' }),
    receipt('over-hour', { deliveredAt: '2026-12-09T13:00:01.000Z' }),
    receipt('undelivered', { deliveredAt: null, readerMachine: null, kind: 'notice' }),
    receipt('own', { authorSession: 'reader' }),
    receipt('standing', { purpose: 'standing' }),
  ])

  expect(result).toEqual({
    receipts: 6,
    excludedStanding: 1,
    excludedOwn: 1,
    byKind: {
      notice: {
        within1Minute: 0,
        from1To2Minutes: 0,
        from2To10Minutes: 0,
        from1To10Minutes: 0,
        from10To60Minutes: 0,
        over1Hour: 0,
        undelivered: 1,
      },
      reply: {
        within1Minute: 1,
        from1To2Minutes: 1,
        from2To10Minutes: 1,
        from1To10Minutes: 2,
        from10To60Minutes: 1,
        over1Hour: 1,
        undelivered: 0,
      },
    },
    byMachine: {
      'machine-a': {
        within1Minute: 1,
        from1To2Minutes: 1,
        from2To10Minutes: 1,
        from1To10Minutes: 2,
        from10To60Minutes: 1,
        over1Hour: 1,
        undelivered: 0,
      },
      unknown: {
        within1Minute: 0,
        from1To2Minutes: 0,
        from2To10Minutes: 0,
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
  [61, 'from1To2Minutes'],
  [120, 'from1To2Minutes'],
  [121, 'from2To10Minutes'],
  [600, 'from2To10Minutes'],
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

test('board reach push delay splits this machine by every delivery point', () => {
  const push = (deliveryPoint: string, seconds: number, purpose = 'information') => ({
    deliveryPoint,
    purpose,
    postedAt: '2026-12-09T12:00:00.000Z',
    sessionStartedAt: '2026-12-09T11:00:00.000Z',
    recordedAt: new Date(Date.parse('2026-12-09T12:00:00.000Z') + seconds * 1_000).toISOString(),
  })
  const result = bucketBoardReachPushDelay([
    push('heartbeat-monitor', 60),
    push('heartbeat-monitor', 120),
    push('after-tool-call', 121),
    push('after-tool-call', 601),
    push('socket-relay', 3_601),
    push('other-point', 30),
    push('after-tool-call', 30, 'standing'),
  ])

  expect(result).toMatchObject({
    pushes: 6,
    excludedStanding: 1,
    byDeliveryPoint: {
      'after-tool-call': { from2To10Minutes: 1, from10To60Minutes: 1 },
      'heartbeat-monitor': { within1Minute: 1, from1To2Minutes: 1 },
      'other-point': { within1Minute: 1 },
      'socket-relay': { over1Hour: 1 },
    },
  })
})

test('delivery buckets for a fixed receipt set stay as they are when receipts also carry acknowledgement', () => {
  const rows = [
    receipt('a', { deliveredAt: '2026-12-09T12:00:59.000Z' }),
    receipt('b', { deliveredAt: '2026-12-09T12:01:30.000Z', readerMachine: 'machine-b' }),
    receipt('c', { deliveredAt: '2026-12-09T12:05:00.000Z', readerMachine: 'machine-b' }),
    receipt('d', { deliveredAt: null, kind: 'notice' }),
  ]
  const expected = bucketBoardReachDelay(rows)
  expect(expected.receipts).toBe(4)
  expect(expected.byMachine['machine-a']).toEqual({
    within1Minute: 1,
    from1To2Minutes: 0,
    from2To10Minutes: 0,
    from1To10Minutes: 0,
    from10To60Minutes: 0,
    over1Hour: 0,
    undelivered: 1,
  })
  expect(expected.byMachine['machine-b']).toEqual({
    within1Minute: 0,
    from1To2Minutes: 1,
    from2To10Minutes: 1,
    from1To10Minutes: 2,
    from10To60Minutes: 0,
    over1Hour: 0,
    undelivered: 0,
  })
})
