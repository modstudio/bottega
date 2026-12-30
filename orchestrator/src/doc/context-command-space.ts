// concern: context command ownership
/** Checks typed CLI spaces against the task, cursor or session context owner. */
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { projectAt, projectByName, projectForTaskKey, projects } from '../project/projects.ts'
import { localRowCommandSpace } from '../record/local-row-command-space.ts'
import type { ContextHolderSelection } from './context-service.ts'
import { contextCursorOwner } from './context-write-adapter.ts'
import { cursorContextHolder } from './doc-subjects.ts'

async function contextProjectId(selection: ContextHolderSelection): Promise<string | null> {
  if (selection.task) {
    const project = projectForTaskKey(selection.task.trim().toUpperCase(), projects())
    if (!project)
      throw new Error(
        `cannot resolve a project for ${selection.task}; inspect ${PLATFORM_SLUG} project list`,
      )
    return project.recordId
  }
  if (selection.cursor) {
    const cursor = await contextCursorOwner(cursorContextHolder(selection.cursor))
    const project = cursor && projectByName(cursor.project)
    if (!project)
      throw new Error(
        'cursor context owner could not be resolved; write from the cursor’s owning session, or on the task',
      )
    return project.recordId
  }
  return projectAt(process.cwd())?.recordId ?? null
}

export async function checkContextCommandSpace(selection: ContextHolderSelection) {
  const selected = await localRowCommandSpace()
  if (!selected) return
  selected.check(await contextProjectId(selection))
  return selected.spaceId
}
