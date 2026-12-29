/** Resolves space selections for record-backed CLI commands. */
import { requestedSpace } from '../../../shared/command-space.ts'
import { recordApiConfigured } from '../../../shared/record-api-url.ts'
import { recordSpaceOwnerRequiredRemedy } from '../../../shared/record-remedies.ts'
import { recordSpaceMembership } from '../../../shared/record-space-membership.ts'
import {
  checkRequestedRecordSpaceOwner,
  requireRequestedRecordSpace,
} from '../../../shared/record-write-space.ts'
import { declaredRecordSpace } from '../project/declared-record-space.ts'
import { type Project, projectByName, projects } from '../project/projects.ts'
import { recordApiClientInjected } from './record-api-client.ts'
import { recordMemberships } from './record-space.ts'

async function memberships() {
  if (!recordApiConfigured() && !recordApiClientInjected())
    throw new Error('a typed --space requires a hosted record; retry without --space')
  return (await recordMemberships()).memberships
}

export async function explicitCommandSpace(project?: Project | null, requested = requestedSpace()) {
  if (requested === undefined) return
  const members = await memberships()
  return project
    ? requireRequestedRecordSpace(
        requested,
        members,
        { kind: 'project', name: project.name },
        {
          [project.name]: declaredRecordSpace(project.settings),
        },
      )
    : requireRequestedRecordSpace(requested, members)
}

export async function requiredCommandSpace(
  verb: string,
  accepts: readonly ('project' | 'account')[] = [],
  requested = requestedSpace(),
) {
  const selected = await explicitCommandSpace(null, requested)
  if (!selected) throw new Error(recordSpaceOwnerRequiredRemedy(verb, accepts))
  return selected
}

export async function requiredHostedCommandSpace(
  verb: string,
  accepts: readonly ('project' | 'account')[] = [],
) {
  if (!recordApiConfigured() && requestedSpace() === undefined) return ''
  return (await requiredCommandSpace(verb, accepts)).spaceId
}

export async function checkCommandProjectSpace(project: Project | string | null) {
  const requested = requestedSpace()
  if (requested === undefined) return
  const row = typeof project === 'string' ? projectByName(project) : project
  if (!row)
    throw new Error(
      'no registered project owns this command; retry without --space or from a registered project',
    )
  await checkRequestedRecordSpaceOwner(
    requested,
    { kind: 'project', name: row.name },
    memberships,
    { [row.name]: declaredRecordSpace(row.settings) },
  )
}

export async function checkCommandNamedSpace(owner: string) {
  await checkRequestedRecordSpaceOwner(
    requestedSpace(),
    { kind: 'space', value: owner },
    memberships,
  )
}

export async function commandSpaceProjects(): Promise<Set<string> | undefined> {
  const requested = requestedSpace()
  if (requested === undefined) return
  const memberSpaces = await memberships()
  const selected = requireRequestedRecordSpace(requested, memberSpaces)
  return new Set(
    [...projects(), ...projects({ retired: true })]
      .filter(
        ({ settings }) =>
          recordSpaceMembership(declaredRecordSpace(settings) ?? '', memberSpaces)?.spaceId ===
          selected.spaceId,
      )
      .map(({ name }) => name),
  )
}
