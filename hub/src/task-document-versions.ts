// concern: task document version reads
/** The one read of a document's previous versions: the record's on a hosted install, the local store's otherwise. */
import { PLATFORM_SLUG } from '../../shared/brand.ts'
import { db } from './db.ts'
import { listLocalPreviousVersions } from './local-task-document-revision.ts'
import { hostedDocumentVersions } from './task-client.ts'
import { getLocalTaskDocument } from './task-document.ts'
import { resolveHostedTaskDocument } from './task-document-hosted.ts'
import type {
  TaskDocumentVersion,
  TaskDocumentVersionPage,
  TaskDocumentVersionQuery,
} from './task-document-revision.ts'
import type { TaskDocument } from './task-document-types.ts'
import type { TaskScope } from './task-identity.ts'
import { type HostedTaskWriteOptions, hostedTaskWriteOptions } from './task-write-destination.ts'

export async function listTaskDocumentVersions(
  reference: string,
  query: TaskDocumentVersionQuery = {},
  options: { hosted?: HostedTaskWriteOptions; scope?: TaskScope } = {},
): Promise<TaskDocumentVersionPage & { document: TaskDocument }> {
  const hosted = await resolveHostedTaskDocument(reference, options.scope, options.hosted)
  if (hosted) {
    const page = await hostedDocumentVersions(
      hosted.document.id,
      query,
      hostedTaskWriteOptions(hosted.project, options.hosted),
    )
    return { document: hosted.document, ...page }
  }
  const document = getLocalTaskDocument(reference, options.scope)
  return { document, ...listLocalPreviousVersions(db(), document.id, query) }
}

export async function getTaskDocumentVersion(
  reference: string,
  version: string,
  options: { hosted?: HostedTaskWriteOptions; scope?: TaskScope } = {},
): Promise<{ document: TaskDocument; previous: TaskDocumentVersion }> {
  const { document, versions } = await listTaskDocumentVersions(reference, { version }, options)
  const previous = versions[0]
  if (!previous)
    throw new Error(
      `${document.label} has no previous version ${version}; list them with \`${PLATFORM_SLUG} task doc versions ${document.label}\``,
    )
  return { document, previous }
}
