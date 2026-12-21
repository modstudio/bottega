// concern: project-hosted-list
/** Lists the hosted projects of one space or of every membership. Must not know the CLI or the local register. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { RecordProject } from '../../../shared/record-project-contract.ts'
import {
  parseRecordSpaceMemberships,
  type RecordSpaceMembership,
  recordSpaceMembership,
} from '../../../shared/record-space-membership.ts'
import { recordApiClient } from '../record/record-api-client.ts'
import { readHostedProjects } from '../record/record-cache-projects.ts'
import { requireHostedRecord } from '../record/record-write-authority.ts'

export type HostedProjectRow = { space: string; project: RecordProject }

type HostedListClient = Parameters<typeof readHostedProjects>[1] &
  Pick<ReturnType<typeof recordApiClient>, 'whoami'>

const LIST_COMMAND = `${PLATFORM_SLUG} project list --hosted`

/** The spaces a hosted listing covers: the one named, or every membership, ordered by slug. */
function hostedListSpaces(
  memberships: readonly RecordSpaceMembership[],
  requested: string | undefined,
): RecordSpaceMembership[] {
  if (requested === undefined) {
    return [...memberships].sort((a, b) => a.slug.localeCompare(b.slug))
  }
  const found = recordSpaceMembership(requested, memberships)
  if (found) return [found]
  const held =
    memberships
      .map(({ slug }) => slug)
      .sort()
      .join(', ') || 'none'
  throw new Error(
    `you are not a member of space ${requested}, so its hosted projects cannot be listed; this account's spaces: ${held}; run \`${LIST_COMMAND}\` without --space to list every space you belong to`,
  )
}

/** Order rows by space slug, then project name, so the same record always prints the same way. */
function sortHostedRows(rows: readonly HostedProjectRow[]): HostedProjectRow[] {
  return [...rows].sort(
    (a, b) => a.space.localeCompare(b.space) || a.project.name.localeCompare(b.project.name),
  )
}

function hostedUnreadableRefusal(space: string, cause: string): string {
  return `space ${space} could not be read (${cause}), so its hosted projects are not listed as empty; run \`${PLATFORM_SLUG} record sign-in --email <email>\` if the session expired, then \`${LIST_COMMAND} --space ${space}\``
}

export function formatHostedProjectLines(rows: readonly HostedProjectRow[]): string[] {
  if (!rows.length) return ['no hosted projects in the listed spaces.']
  const width = Math.max(...rows.map((row) => row.space.length))
  return rows.map(({ space, project }) => {
    const retired = project.retiredAt ? '  retired' : ''
    return `${space.padEnd(width)}  ${project.name.padEnd(14)} ${(project.stack ?? '—').padEnd(22)} ${project.keyPrefixes.join(',')}${retired}`
  })
}

/** Reads each listed space on its own so an unreadable one refuses by name instead of printing empty. */
export async function listHostedProjects(
  input: { space?: string; retired?: boolean },
  client: HostedListClient = recordApiClient(),
): Promise<HostedProjectRow[]> {
  const memberships = parseRecordSpaceMemberships((await client.whoami()).memberships)
  const spaces = hostedListSpaces(memberships, input.space)
  const rows: HostedProjectRow[] = []
  for (const space of spaces) {
    let projects: RecordProject[]
    try {
      projects = await readHostedProjects([space.spaceId], client)
    } catch (error) {
      throw new Error(
        hostedUnreadableRefusal(space.slug, error instanceof Error ? error.message : String(error)),
      )
    }
    rows.push(
      ...projects
        .filter((project) => input.retired || !project.retiredAt)
        .map((project) => ({ space: space.slug, project })),
    )
  }
  return sortHostedRows(rows)
}

/** The command's entry: refuse a local-only install, then list and render. */
export async function hostedProjectListOutput(
  input: { space?: string; json: boolean; retired?: boolean },
  client?: HostedListClient,
): Promise<string[]> {
  if (!client) requireHostedRecord(LIST_COMMAND)
  const rows = await listHostedProjects({ space: input.space, retired: input.retired }, client)
  if (input.json) return [JSON.stringify(rows.map(({ space, project }) => ({ space, ...project })))]
  return formatHostedProjectLines(rows)
}

type ListFlags = { has: (name: string) => boolean; flag: (name: string) => string | undefined }

/** The hosted listing's lines when `--hosted` is given; undefined for the local listing, which refuses a `--space` it would ignore. */
export async function hostedListFromFlags(flags: ListFlags): Promise<string[] | undefined> {
  const space = flags.flag('space')
  if (flags.has('hosted'))
    return hostedProjectListOutput({
      space,
      json: flags.has('json'),
      retired: flags.has('retired'),
    })
  if (space !== undefined)
    throw new Error(
      `--space applies only to the hosted listing; run \`${LIST_COMMAND} --space ${space}\``,
    )
  return undefined
}
