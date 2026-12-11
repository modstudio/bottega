// concern: board-reach-delay
/** Purely excludes and buckets hosted board receipt delivery delays. */

import type { HostedBoardReachReceipt } from '../record/record-board-contract.ts'

export const BOARD_REACH_DELAY_BUCKETS = [
  { bucket: 'within1Minute', maximumSeconds: 60, label: '<=1 min' },
  { bucket: 'from1To2Minutes', maximumSeconds: 120, label: '1-2 min' },
  { bucket: 'from2To10Minutes', maximumSeconds: 600, label: '2-10 min' },
  { bucket: 'from10To60Minutes', maximumSeconds: 3_600, label: '10-60 min' },
  { bucket: 'over1Hour', maximumSeconds: null, label: '>1 h' },
] as const

type BoardDelayBucketKey = (typeof BOARD_REACH_DELAY_BUCKETS)[number]['bucket']

export type BoardDelayBuckets = Record<BoardDelayBucketKey, number> & {
  /** Compatibility aggregate retained for existing JSON consumers. */
  from1To10Minutes: number
  undelivered: number
}

const emptyBuckets = (): BoardDelayBuckets => ({
  within1Minute: 0,
  from1To2Minutes: 0,
  from2To10Minutes: 0,
  from1To10Minutes: 0,
  from10To60Minutes: 0,
  over1Hour: 0,
  undelivered: 0,
})

type BoardDelayRow = Pick<HostedBoardReachReceipt, 'postedAt' | 'sessionStartedAt' | 'deliveredAt'>

function addDelay(buckets: BoardDelayBuckets, row: BoardDelayRow): void {
  if (row.deliveredAt === null) {
    buckets.undelivered++
    return
  }
  const start = Math.max(Date.parse(row.postedAt), Date.parse(row.sessionStartedAt))
  const seconds = Math.max(0, Date.parse(row.deliveredAt) - start) / 1_000
  if (seconds > 60 && seconds <= 600) buckets.from1To10Minutes++
  const bucket = BOARD_REACH_DELAY_BUCKETS.find(
    ({ maximumSeconds }) => maximumSeconds === null || seconds <= maximumSeconds,
  )
  if (bucket) buckets[bucket.bucket]++
}

export type BoardReachPushDelay = {
  deliveryPoint: string
  purpose?: string
  postedAt: string
  sessionStartedAt: string
  recordedAt: string
}

export function bucketBoardReachPushDelay(rows: BoardReachPushDelay[]) {
  const included = rows.filter((row) => row.purpose !== 'standing')
  const byDeliveryPoint: Record<string, BoardDelayBuckets> = {}
  for (const row of included) {
    if (!byDeliveryPoint[row.deliveryPoint]) byDeliveryPoint[row.deliveryPoint] = emptyBuckets()
    const buckets = byDeliveryPoint[row.deliveryPoint]!
    addDelay(buckets, {
      postedAt: row.postedAt,
      sessionStartedAt: row.sessionStartedAt,
      deliveredAt: row.recordedAt,
    })
  }
  return {
    pushes: included.length,
    excludedStanding: rows.length - included.length,
    byDeliveryPoint: Object.fromEntries(
      Object.entries(byDeliveryPoint).sort(([left], [right]) => left.localeCompare(right)),
    ),
  }
}

const groupedBuckets = (
  rows: HostedBoardReachReceipt[],
  keyOf: (row: HostedBoardReachReceipt) => string,
): Record<string, BoardDelayBuckets> => {
  const groups: Record<string, BoardDelayBuckets> = {}
  for (const row of rows) {
    const key = keyOf(row)
    if (!groups[key]) groups[key] = emptyBuckets()
    const buckets = groups[key]
    addDelay(buckets, row)
  }
  return Object.fromEntries(
    Object.entries(groups).sort(([left], [right]) => left.localeCompare(right)),
  )
}

export function bucketBoardReachDelay(rows: HostedBoardReachReceipt[]) {
  const withoutStanding = rows.filter((row) => row.purpose !== 'standing')
  const included = withoutStanding.filter(
    (row) => row.authorSession === null || row.authorSession !== row.readerSession,
  )
  return {
    receipts: included.length,
    excludedStanding: rows.length - withoutStanding.length,
    excludedOwn: withoutStanding.length - included.length,
    byKind: groupedBuckets(included, (row) => row.kind),
    byMachine: groupedBuckets(included, (row) => row.readerMachine ?? 'unknown'),
  }
}
