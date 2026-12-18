// concern: board-reach-bucket
/** Purely excludes hosted reach receipts and buckets post-to-event seconds; shared by delay and acknowledgement. */

import type { HostedBoardReachReceipt } from '../record/record-board-contract.ts'

export const BOARD_REACH_DELAY_BUCKETS = [
  { bucket: 'within1Minute', maximumSeconds: 60, label: '<=1 min' },
  { bucket: 'from1To2Minutes', maximumSeconds: 120, label: '1-2 min' },
  { bucket: 'from2To10Minutes', maximumSeconds: 600, label: '2-10 min' },
  { bucket: 'from10To60Minutes', maximumSeconds: 3_600, label: '10-60 min' },
  { bucket: 'over1Hour', maximumSeconds: null, label: '>1 h' },
] as const

export type BoardReachBucketKey = (typeof BOARD_REACH_DELAY_BUCKETS)[number]['bucket']

type StartFacts = Pick<HostedBoardReachReceipt, 'postedAt' | 'sessionStartedAt'>

/** Seconds from the later of posting and session start to the event, never negative. */
export function reachSeconds(row: StartFacts, eventAt: string): number {
  const start = Math.max(Date.parse(row.postedAt), Date.parse(row.sessionStartedAt))
  return Math.max(0, Date.parse(eventAt) - start) / 1_000
}

export function reachBucketKey(seconds: number): BoardReachBucketKey | undefined {
  return BOARD_REACH_DELAY_BUCKETS.find(
    ({ maximumSeconds }) => maximumSeconds === null || seconds <= maximumSeconds,
  )?.bucket
}

/** Drops standing messages and receipts the reader's own session authored. */
export function measuredReachReceipts(rows: HostedBoardReachReceipt[]) {
  const withoutStanding = rows.filter((row) => row.purpose !== 'standing')
  const included = withoutStanding.filter(
    (row) => row.authorSession === null || row.authorSession !== row.readerSession,
  )
  return {
    included,
    excludedStanding: rows.length - withoutStanding.length,
    excludedOwn: withoutStanding.length - included.length,
  }
}

/** Groups rows under a key, adding each to its group's counters, groups ordered by key. */
export function groupedReachBuckets<Row, Buckets>(
  rows: Row[],
  keyOf: (row: Row) => string,
  empty: () => Buckets,
  add: (buckets: Buckets, row: Row) => void,
): Record<string, Buckets> {
  const groups: Record<string, Buckets> = {}
  for (const row of rows) {
    const key = keyOf(row)
    const buckets = groups[key] ?? empty()
    groups[key] = buckets
    add(buckets, row)
  }
  return Object.fromEntries(
    Object.entries(groups).sort(([left], [right]) => left.localeCompare(right)),
  )
}
