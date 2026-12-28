// concern: hosted task document history
/** Owns the record's store of replaced task document versions: the row kept inside the applying transaction and the tenant-scoped, capped read. Knows the record's SQL; must not know a local store or a surface. */
import type { SQL } from 'bun'
import { newRecordId } from '../../shared/record/schema.ts'
import { type TaskIdentity, withHostedTenant } from './hosted-tenant.ts'
import {
  TASK_DOCUMENT_VERSION_PAGE,
  type TaskDocumentVersionPage,
  type TaskDocumentVersionQuery,
  type TaskDocumentVersionRow,
  versionCursorPosition,
  versionPage,
} from './task-document-revision.ts'

/** The author is the record user applying the replacing change. Values come from the stored row, already masked. */
export async function keepHostedPreviousVersion(
  tx: SQL,
  identity: TaskIdentity,
  previous: { id: string; version: string; role: string | null; title: string; body: string },
): Promise<void> {
  await tx`INSERT INTO hub_task_document_revision
      (id,space_id,document_id,replaced_version,role,title,body,author_name,replaced_at)
    VALUES (${newRecordId()}::uuid,${identity.spaceId}::uuid,${previous.id}::uuid,${previous.version},
      ${previous.role},${previous.title},${previous.body},
      (SELECT name FROM "user" WHERE id=${identity.userId}::uuid),clock_timestamp())`
}

export async function listHostedPreviousVersions(
  client: SQL,
  identity: TaskIdentity,
  documentId: string,
  query: TaskDocumentVersionQuery = {},
  spaceId = identity.spaceId,
): Promise<TaskDocumentVersionPage> {
  const after = query.cursor ? versionCursorPosition(query.cursor) : null
  const version = query.version ?? null
  return withHostedTenant(client, identity, async (tx) => {
    const rows = (await tx`SELECT id::text id,replaced_version AS version,role,title,body,
        author_name AS author,replaced_at::text AS at
      FROM hub_task_document_revision
      WHERE space_id=${spaceId}::uuid AND document_id=${documentId}::uuid
        AND (${version}::text IS NULL OR replaced_version=${version}::text)
        AND (${after?.at ?? null}::timestamptz IS NULL OR
          (replaced_at,id) < (${after?.at ?? null}::timestamptz,${after?.id ?? null}::uuid))
      ORDER BY replaced_at DESC,id DESC
      LIMIT ${TASK_DOCUMENT_VERSION_PAGE + 1}`) as TaskDocumentVersionRow[]
    return versionPage(rows)
  })
}
