// concern: board-reach-delay
/** Purely excludes and buckets hosted board receipt delivery delays. */

import type { HostedBoardReachReceipt } from '../record/record-board-contract.ts'
import {
  type BoardReachBucketKey,
  groupedReachBuckets,
  measuredReachReceipts,
  reachBucketKey,
  reachSeconds,
} from './board-reach-bucket.ts'

type BoardDelayBuckets = Record<BoardReachBucketKey, number> & {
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
  const seconds = reachSeconds(row, row.deliveredAt)
  if (seconds > 60 && seconds <= 600) buckets.from1To10Minutes++
  const bucket = reachBucketKey(seconds)
  if (bucket) buckets[bucket]++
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
  return {
    pushes: included.length,
    excludedStanding: rows.length - included.length,
    byDeliveryPoint: groupedReachBuckets(
      included,
      (row) => row.deliveryPoint,
      emptyBuckets,
      (buckets, row) =>
        addDelay(buckets, {
          postedAt: row.postedAt,
          sessionStartedAt: row.sessionStartedAt,
          deliveredAt: row.recordedAt,
        }),
    ),
  }
}

export function bucketBoardReachDelay(rows: HostedBoardReachReceipt[]) {
  const { included, excludedStanding, excludedOwn } = measuredReachReceipts(rows)
  return {
    receipts: included.length,
    excludedStanding,
    excludedOwn,
    byKind: groupedReachBuckets(included, (row) => row.kind, emptyBuckets, addDelay),
    byMachine: groupedReachBuckets(
      included,
      (row) => row.readerMachine ?? 'unknown',
      emptyBuckets,
      addDelay,
    ),
  }
}
