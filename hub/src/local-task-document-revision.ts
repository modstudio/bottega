// concern: local task document history
/** The local-only install's store of replaced task document versions. Knows the local database; must not know the hosted record or a surface. */
import type { Database } from 'bun:sqlite'
import { newRecordId } from '../../shared/record/schema.ts'
import {
  type Replaceable,
  TASK_DOCUMENT_VERSION_PAGE,
  type TaskDocumentVersionPage,
  type TaskDocumentVersionQuery,
  type TaskDocumentVersionRow,
  versionCursorPosition,
  versionPage,
} from './task-document-revision.ts'

export function keepLocalPreviousVersion(
  conn: Database,
  previous: Replaceable & { id: string; task_record_id: string; version: string },
  replaced: { author: string | null; at: string },
): void {
  conn
    .query(
      `INSERT INTO task_document_revision
         (record_id,task_record_id,document_record_id,replaced_version,role,title,body,author_name,replaced_at)
       VALUES (?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      newRecordId(),
      previous.task_record_id,
      previous.id,
      previous.version,
      previous.role,
      previous.title,
      previous.body,
      replaced.author,
      replaced.at,
    )
}

export function listLocalPreviousVersions(
  conn: Database,
  documentId: string,
  query: TaskDocumentVersionQuery = {},
): TaskDocumentVersionPage {
  const after = query.cursor ? versionCursorPosition(query.cursor) : null
  const rows = conn
    .query<TaskDocumentVersionRow, (string | number | null)[]>(
      `SELECT record_id AS id, replaced_version AS version, role, title, body,
              author_name AS author, replaced_at AS at
         FROM task_document_revision
        WHERE document_record_id = ?1
          AND (?2 IS NULL OR replaced_version = ?2)
          AND (?3 IS NULL OR (replaced_at, record_id) < (?3, ?4))
        ORDER BY replaced_at DESC, record_id DESC
        LIMIT ?5`,
    )
    .all(
      documentId,
      query.version ?? null,
      after?.at ?? null,
      after?.id ?? null,
      TASK_DOCUMENT_VERSION_PAGE + 1,
    )
  return versionPage(rows)
}
