// concern: task document inventory read
/** Reads every live task document from where this install's record is. Changes no document. */
import { resolveHostedUrl } from '../../shared/hosted-url.ts'
import { MISSING_HOSTED_URL_REMEDY, reportedWriteMode } from './hosted-write-mode.ts'
import { readInstallBinding } from './install-binding.ts'
import type { TaskDocumentRecord } from './task-document-types.ts'
import { listHostedTaskDocumentRecords } from './task-hosted-record.ts'
import { listLocalTaskDocumentRecords } from './task-local-read.ts'
import {
  type HostedTaskWriteOptions,
  hostedTaskWriteOptions,
  registeredTaskProject,
} from './task-write-destination.ts'

export async function readTaskDocumentRecords(
  project?: string,
  hosted?: HostedTaskWriteOptions,
): Promise<TaskDocumentRecord[]> {
  // Refuses an unregistered project before either store; only the hosted record needs a space.
  if (project) registeredTaskProject(project)
  const mode = reportedWriteMode(hosted?.baseUrl ?? resolveHostedUrl(), readInstallBinding())
  if (mode === 'hosted-unavailable')
    throw new Error(
      `this install is bound to a hosted record it has no address for, so no task document could be read. ${MISSING_HOSTED_URL_REMEDY}`,
    )
  if (project && mode === 'hosted-configured') hostedTaskWriteOptions(project)
  const documents =
    mode === 'hosted-configured'
      ? await listHostedTaskDocumentRecords(project, hosted)
      : listLocalTaskDocumentRecords(project)
  return documents.sort(
    (left, right) =>
      left.project.localeCompare(right.project) ||
      left.task_key.localeCompare(right.task_key, undefined, { numeric: true }) ||
      (left.number ?? 0) - (right.number ?? 0),
  )
}
