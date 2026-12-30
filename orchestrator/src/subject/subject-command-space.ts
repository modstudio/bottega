// concern: space-aware subject selection for commands, tools and article writes
import { projectByName } from '../project/projects.ts'
import { explicitCommandSpace } from '../record/record-command-space.ts'
import { listHostedCommandSubjects } from './subject-client.ts'
import { resolveHostedSubject } from './subject-match.ts'
import { listSubjects, resolveSubject } from './subjects.ts'

/** Reads a named space's catalogue from the record, and the project's own from the local store. */
export function subjectsInSpace(project: string, spaceId: string | undefined) {
  const read = (retired: boolean) =>
    spaceId
      ? listHostedCommandSubjects(project, spaceId, retired)
      : listSubjects(project, { retired })
  let catalogue: ReturnType<typeof listHostedCommandSubjects> | undefined
  const resolve = async (value: string) => {
    if (!spaceId) return resolveSubject(project, value)
    catalogue ??= listHostedCommandSubjects(project, spaceId, true)
    return resolveHostedSubject(project, value, await catalogue)
  }
  return { read, resolve }
}

export async function subjectCommandSelection(project: string) {
  const selected = await explicitCommandSpace(() => {
    const row = projectByName(project)
    if (!row) throw new Error(`unknown project '${project}'`)
    return row
  })
  return subjectsInSpace(project, selected?.spaceId)
}
