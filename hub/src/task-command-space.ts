// concern: task command space
import { requestedSpace } from '../../shared/command-space.ts'
import { resolveHostedUrl } from '../../shared/hosted-url.ts'
import { hasRecordIdShape } from '../../shared/record-id.ts'
import { MISSING_HOSTED_URL_REMEDY } from './hosted-write-mode.ts'
import { everyRegisteredProject } from './projects.ts'
import { hubCommandSpace } from './record-command-space.ts'
import { listTasks, localTaskStatusCategory, showTask } from './task.ts'
import { hostedListTasks } from './task-client.ts'
import { taskDocumentMirrorOwner } from './task-document-hosted.ts'
import { readTaskDocumentRecords } from './task-document-inventory.ts'
import { parseTaskDocumentLabel } from './task-document-label.ts'
import {
  hostedTaskRow,
  listHostedTaskDocumentRecords,
  showHostedTask,
} from './task-hosted-record.ts'
import { projectOwningTaskKey } from './task-identity.ts'

export function requireTaskCommandHosting(): void {
  if (!resolveHostedUrl()) throw new Error(MISSING_HOSTED_URL_REMEDY)
}

export async function taskCommandScope(key: string, project?: string, document = false) {
  if (requestedSpace() === undefined) return { project }
  requireTaskCommandHosting()
  const space = (await hubCommandSpace())!
  const registered = everyRegisteredProject()
  if (document && hasRecordIdShape(key)) {
    const owner = taskDocumentMirrorOwner(key)
    space.checkProject(owner.project)
    return { project: owner.project }
  }
  const taskKey = document ? parseTaskDocumentLabel(key).taskKey : key
  const owner = project ?? projectOwningTaskKey(taskKey, registered)?.name
  if (owner) {
    space.checkProject(owner)
    return { project: owner }
  }
  const shown = await showTask(taskKey)
  space.checkProject(shown.task.project)
  return { project: shown.task.project }
}

function filterCommandProjects(projects: Set<string>, project?: string) {
  return (candidate: string) => projects.has(candidate) && (!project || candidate === project)
}

export async function listCommandTasks(filters: Parameters<typeof listTasks>[0] = {}) {
  const space = await hubCommandSpace()
  if (!space) return listTasks(filters)
  requireTaskCommandHosting()
  const accepts = filterCommandProjects(space.projects(), filters.project)
  if (filters.project && !accepts(filters.project)) return []
  if (filters.status) localTaskStatusCategory(filters.status)
  const { tasks } = await hostedListTasks({ recordSpace: space.spaceId }, filters)
  return tasks
    .filter(({ project }) => accepts(project))
    .map(hostedTaskRow)
    .sort(
      (left, right) =>
        left.project.localeCompare(right.project) || left.key.localeCompare(right.key),
    )
}

export async function listCommandTaskDocuments(project?: string) {
  const space = await hubCommandSpace()
  if (!space) return readTaskDocumentRecords(project)
  requireTaskCommandHosting()
  const accepts = filterCommandProjects(space.projects(), project)
  if (project && !accepts(project)) return []
  return (await listHostedTaskDocumentRecords(project, undefined, space.spaceId))
    .filter((row) => accepts(row.project))
    .sort(
      (left, right) =>
        left.project.localeCompare(right.project) ||
        left.task_key.localeCompare(right.task_key, undefined, { numeric: true }) ||
        (left.number ?? 0) - (right.number ?? 0),
    )
}

export async function checkTaskCreationSpace(project: string) {
  const space = await hubCommandSpace()
  if (!space) return
  space.checkProject(project)
  requireTaskCommandHosting()
}

export function taskCommandParentVerifier() {
  if (requestedSpace() === undefined) return
  return async (key: string, project: string) => {
    await showHostedTask(key, { project })
  }
}
