// concern: board-reach-delay
/** Purely excludes and buckets hosted board receipt delivery delays. */

import type { HostedBoardReachReceipt } from '../record/record-board-contract.ts'

export type BoardDelayBuckets = {
  within1Minute: number
  from1To10Minutes: number
  from10To60Minutes: number
  over1Hour: number
  undelivered: number
}

const emptyBuckets = (): BoardDelayBuckets => ({
  within1Minute: 0,
  from1To10Minutes: 0,
  from10To60Minutes: 0,
  over1Hour: 0,
  undelivered: 0,
})

function addDelay(buckets: BoardDelayBuckets, row: HostedBoardReachReceipt): void {
  if (row.deliveredAt === null) {
    buckets.undelivered++
    return
  }
  const start = Math.max(Date.parse(row.postedAt), Date.parse(row.sessionStartedAt))
  const seconds = Math.max(0, Date.parse(row.deliveredAt) - start) / 1_000
  if (seconds <= 60) buckets.within1Minute++
  else if (seconds <= 600) buckets.from1To10Minutes++
  else if (seconds <= 3_600) buckets.from10To60Minutes++
  else buckets.over1Hour++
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
