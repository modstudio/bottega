// concern: hosted task document list
/** Reads one capped, cursor-paged page of a space's live task documents from the record. Writes nothing. */
import type { SQL } from 'bun'
import {
  decodeHostedPullCursor,
  encodeHostedPullCursor,
  type HostedPullMeasuredRow,
  hostedPullBodyCandidates,
  hostedPullLimit,
  hostedPullPage,
  hostedPullRowValue,
} from './hosted-pull-page.ts'
import type { HostedDocument } from './hosted-tasks.ts'
import { type TaskIdentity, withHostedTenant } from './hosted-tenant.ts'

const streams = ['documents'] as const

export async function listHostedDocumentPage(
  client: SQL,
  identity: TaskIdentity,
  filters: { project?: string; cursor?: string; limit?: number },
) {
  return withHostedTenant(client, identity, async (tx) => {
    const limit = hostedPullLimit(filters.limit)
    const cursor = decodeHostedPullCursor(filters.cursor, streams)
    const candidates = await hostedPullBodyCandidates<HostedPullMeasuredRow<HostedDocument>>(
      tx,
      tx.unsafe('body'),
      limit,
    )`
        SELECT * FROM hub_task_document WHERE space_id=${identity.spaceId}::uuid
        AND (${filters.project ?? null}::text IS NULL OR project_name=${filters.project ?? null})
        AND (updated_at,id) > (${cursor.at}::timestamptz,${cursor.id}::uuid)
        AND deleted_at IS NULL
    `
    const result = hostedPullPage(streams, cursor, candidates, limit)
    // A single stream has no next stream to advance to.
    if (result.kind !== 'page') throw new Error('the task document page did not resolve')
    return {
      documents: result.rows.map((row) => hostedPullRowValue<HostedDocument>(row)),
      cursor: encodeHostedPullCursor(result.cursor),
      more: result.more,
    }
  })
}
