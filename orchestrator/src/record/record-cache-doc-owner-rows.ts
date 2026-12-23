// concern: record-cache-doc-owner-rows
/** Reads each cached doc's address and stored space; the mirror engine owns the local doc table. */

import type { Database } from 'bun:sqlite'
import type { LocalDocRow } from './record-doc-owner-report.ts'

export function cachedDocOwnerRows(local: Database): LocalDocRow[] {
  return local
    .query<
      {
        scope: string
        subject: string | null
        owner: string | null
        slug: string
        space_id: string | null
      },
      []
    >('SELECT scope,subject,owner,slug,space_id FROM doc ORDER BY scope,subject,owner,slug')
    .all()
    .map((row) => ({
      scope: row.scope,
      subject: row.subject,
      owner: row.owner,
      slug: row.slug,
      spaceId: row.space_id,
    }))
}
