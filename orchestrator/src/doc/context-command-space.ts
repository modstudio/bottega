// concern: context command ownership
/** Checks a typed space against the owner that the context item's write goes to. */
import { projectByName } from '../project/projects.ts'
import { localRowCommandSpace } from '../record/local-row-command-space.ts'
import { contextItemOwner } from './context-item-hosted-client.ts'
import type { ContextHolderSelection } from './context-service.ts'
import { contextTaskProject } from './context-write-adapter.ts'
import { cursorContextHolder } from './doc-subjects.ts'

async function contextProjectId(selection: ContextHolderSelection): Promise<string | null> {
  if (selection.task) return contextTaskProject(selection.task).recordId
  // A session's owner is its checkout's project, so the id does not matter here.
  const owner = await contextItemOwner(
    selection.cursor
      ? cursorContextHolder(selection.cursor)
      : `session:${selection.session ?? 'current'}`,
  )
  const name =
    owner?.kind === 'project'
      ? owner.name
      : owner?.kind === 'session'
        ? owner.checkoutProject
        : null
  return (name && projectByName(name)?.recordId) || null
}

export async function checkContextCommandSpace(selection: ContextHolderSelection) {
  const selected = await localRowCommandSpace()
  if (!selected) return
  selected.check(await contextProjectId(selection))
  return selected.spaceId
}
