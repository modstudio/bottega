// concern: space-aware subject selection for the CLI and docs MCP
import { projectByName } from '../project/projects.ts'
import { explicitCommandSpace } from '../record/record-command-space.ts'
import { listHostedCommandSubjects } from './subject-client.ts'
import { resolveHostedSubject } from './subject-match.ts'
import { listSubjects, resolveSubject } from './subjects.ts'

export async function subjectCommandSelection(project: string) {
  const selected = await subjectCommandSpace(project)
  const read = (retired: boolean) =>
    selected
      ? listHostedCommandSubjects(project, selected.spaceId, retired)
      : listSubjects(project, { retired })
  const resolve = async (value: string) => {
    if (!selected) return resolveSubject(project, value)
    return resolveHostedSubject(project, value, await read(true))
  }
  return { read, resolve }
}

function subjectCommandSpace(project: string) {
  return explicitCommandSpace(() => {
    const row = projectByName(project)
    if (!row) throw new Error(`unknown project '${project}'`)
    return row
  })
}
