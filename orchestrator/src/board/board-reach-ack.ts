// concern: board-reach-ack
/** Purely excludes and buckets hosted board receipt time-to-acknowledgement by reader machine. */

import type { HostedBoardReachReceipt } from '../record/record-board-contract.ts'
import {
  BOARD_REACH_DELAY_BUCKETS,
  type BoardReachBucketKey,
  groupedReachBuckets,
  measuredReachReceipts,
  reachBucketKey,
  reachSeconds,
} from './board-reach-bucket.ts'

type AckBucketKey = BoardReachBucketKey

type BoardAckBuckets = Record<AckBucketKey, number> & { notAcknowledged: number }

const emptyAckBuckets = (): BoardAckBuckets => ({
  within1Minute: 0,
  from1To2Minutes: 0,
  from2To10Minutes: 0,
  from10To60Minutes: 0,
  over1Hour: 0,
  notAcknowledged: 0,
})

function addAck(buckets: BoardAckBuckets, row: HostedBoardReachReceipt): void {
  if (!row.acknowledgedAt) {
    buckets.notAcknowledged++
    return
  }
  const bucket = reachBucketKey(reachSeconds(row, row.acknowledgedAt))
  if (bucket) buckets[bucket]++
}

export function bucketBoardReachAck(rows: HostedBoardReachReceipt[]) {
  const { included, excludedStanding, excludedOwn } = measuredReachReceipts(rows)
  return {
    receipts: included.length,
    excludedStanding,
    excludedOwn,
    byMachine: groupedReachBuckets(
      included,
      (row) => row.readerMachine ?? 'unknown',
      emptyAckBuckets,
      addAck,
    ),
  }
}

export function renderBoardReachAck(ack: ReturnType<typeof bucketBoardReachAck>): string[] {
  return [
    'Time to acknowledgement:',
    `Receipts measured: ${ack.receipts}; excluded standing: ${ack.excludedStanding}; excluded reader-owned: ${ack.excludedOwn}`,
    'By reader machine:',
    ...Object.entries(ack.byMachine).map(([machine, buckets]) => {
      const counts = BOARD_REACH_DELAY_BUCKETS.map(
        (bucket) => `${bucket.label} ${buckets[bucket.bucket]}`,
      )
      return `${machine}: ${[...counts, `not acknowledged ${buckets.notAcknowledged}`].join(', ')}`
    }),
  ]
}
