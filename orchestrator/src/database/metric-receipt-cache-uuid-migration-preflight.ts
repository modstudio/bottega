import type { Database } from 'bun:sqlite'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { refusal } from '../../../shared/refusal.ts'
import { RefusalError } from '../refusal-error.ts'

/** Refuse a UUID-key rebuild that would drop or merge an invalid metric identity. */
function invalidMetricIdentityDays(database: Database): string[] {
  return database
    .query<{ day: string }, []>(
      `SELECT CASE WHEN day IS NULL THEN '<NULL>' WHEN trim(day)='' THEN '<empty>' ELSE day END day
       FROM metric
       WHERE day IS NULL OR trim(day)=''
          OR record_id IS NULL OR trim(record_id)=''
          OR record_id IN (
            SELECT record_id FROM metric
            WHERE record_id IS NOT NULL AND trim(record_id)<>''
            GROUP BY record_id HAVING COUNT(*) > 1
          )
       ORDER BY day`,
    )
    .all()
    .map((row) => row.day)
}

/** Run the metric identity preflight before either table rebuild starts. */
export function assertMetricIdentities(database: Database): void {
  const days = invalidMetricIdentityDays(database)
  if (!days.length) return
  throw new RefusalError(
    refusal(
      'database.metric-receipt-cache-identities-invalid',
      `refusing metric/receipt cache UUID-key migration: metric.day is NULL or empty, or metric.record_id is NULL, empty, or duplicate for days [${days.join(',')}]`,
      {
        kind: 'edit',
        text: `repair the named metric identities, then run \`${PLATFORM_SLUG} machine migrate\``,
      },
    ),
  )
}
