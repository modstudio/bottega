// concern: board-reach-ack
/** Purely excludes and buckets hosted board receipt time-to-acknowledgement by reader machine. */

import type { HostedBoardReachReceipt } from '../record/record-board-contract.ts'
import { BOARD_REACH_DELAY_BUCKETS } from './board-reach-delay.ts'

type AckBucketKey = (typeof BOARD_REACH_DELAY_BUCKETS)[number]['bucket']

export type BoardAckBuckets = Record<AckBucketKey, number> & { notAcknowledged: number }

const emptyAckBuckets = (): BoardAckBuckets => ({
  within1Minute: 0,
  from1To2Minutes: 0,
  from2To10Minutes: 0,
  from10To60Minutes: 0,
  over1Hour: 0,
  notAcknowledged: 0,
})

function addAck(buckets: BoardAckBuckets, row: HostedBoardReachReceipt): void {
  if (row.acknowledgedAt === null) {
    buckets.notAcknowledged++
    return
  }
  const start = Math.max(Date.parse(row.postedAt), Date.parse(row.sessionStartedAt))
  const seconds = Math.max(0, Date.parse(row.acknowledgedAt) - start) / 1_000
  const bucket = BOARD_REACH_DELAY_BUCKETS.find(
    ({ maximumSeconds }) => maximumSeconds === null || seconds <= maximumSeconds,
  )
  if (bucket) buckets[bucket.bucket]++
}

export function bucketBoardReachAck(rows: HostedBoardReachReceipt[]) {
  const withoutStanding = rows.filter((row) => row.purpose !== 'standing')
  const included = withoutStanding.filter(
    (row) => row.authorSession === null || row.authorSession !== row.readerSession,
  )
  const groups: Record<string, BoardAckBuckets> = {}
  for (const row of included) {
    const key = row.readerMachine ?? 'unknown'
    if (!groups[key]) groups[key] = emptyAckBuckets()
    addAck(groups[key], row)
  }
  return {
    receipts: included.length,
    excludedStanding: rows.length - withoutStanding.length,
    excludedOwn: withoutStanding.length - included.length,
    byMachine: Object.fromEntries(
      Object.entries(groups).sort(([left], [right]) => left.localeCompare(right)),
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
