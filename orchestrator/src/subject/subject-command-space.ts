// concern: space-aware subject selection for the CLI and docs MCP
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { projectByName } from '../project/projects.ts'
import { explicitCommandSpace } from '../record/record-command-space.ts'
import { listHostedCommandSubjects } from './subject-client.ts'
import { listSubjects, resolveSubject } from './subjects.ts'

export async function subjectCommandSelection(project: string) {
  const selected = await subjectCommandSpace(project)
  const read = (retired: boolean) =>
    selected
      ? listHostedCommandSubjects(project, selected.spaceId, retired)
      : listSubjects(project, { retired })
  const resolve = async (value: string) => {
    if (!selected) return resolveSubject(project, value)
    const rows = await read(true)
    const byId = rows.find((row) => row.id === value)
    const named = rows.filter((row) => !row.retiredAt && row.name === value)
    if (byId) return byId
    if (named.length === 1) return named[0]!
    throw new Error(
      `cannot resolve subject ${JSON.stringify(value)} in project ${project}; run ${PLATFORM_SLUG} doc subject list ${project}`,
    )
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
