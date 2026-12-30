/** Resolves space selections for record-backed CLI commands. */
import { requestedSpace } from '../../../shared/command-space.ts'
import { recordApiConfigured } from '../../../shared/record-api-url.ts'
import { recordSpaceOwnerRequiredRemedy } from '../../../shared/record-remedies.ts'
import {
  checkRequestedRecordSpaceOwner,
  commandProjectsInSpace,
  requireRequestedRecordSpace,
} from '../../../shared/record-write-space.ts'
import { declaredRecordSpace } from '../project/declared-record-space.ts'
import { type Project, projectByName, projects } from '../project/projects.ts'
import { recordApiClient, recordApiClientInjected } from './record-api-client.ts'
import { recordMembershipsFromIdentity } from './record-space.ts'

export async function commandSpaceIdentity() {
  if (!recordApiConfigured() && !recordApiClientInjected())
    throw new Error('a typed --space requires a hosted record; retry without --space')
  const identity = await recordApiClient().whoami()
  return {
    ...recordMembershipsFromIdentity(identity),
    personalSpaceId: identity.personalSpaceId,
    userId: String(identity.user.id),
  }
}

async function memberships() {
  return (await commandSpaceIdentity()).memberships
}

async function requireProjectCommandSpace(project: Project, requested: string) {
  return requireRequestedRecordSpace(
    requested,
    await memberships(),
    { kind: 'project', name: project.name },
    { [project.name]: declaredRecordSpace(project.settings) },
  )
}

export async function explicitCommandSpace(
  project?: Project | null | (() => Project),
  requested = requestedSpace(),
) {
  if (requested === undefined) return
  const owner = typeof project === 'function' ? project() : project
  return owner
    ? requireProjectCommandSpace(owner, requested)
    : requireRequestedRecordSpace(requested, await memberships())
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
  await requireProjectCommandSpace(row, requested)
}

export async function checkCommandNamedSpace(owner: string, requested = requestedSpace()) {
  await checkRequestedRecordSpaceOwner(requested, { kind: 'space', value: owner }, memberships)
}

export async function commandSpaceSelection() {
  const requested = requestedSpace()
  if (requested === undefined) return
  const memberSpaces = await memberships()
  const selected = requireRequestedRecordSpace(requested, memberSpaces)
  const projectNames = commandProjectsInSpace(
    [...projects(), ...projects({ retired: true })].map(({ name, settings }) => ({
      name,
      space: declaredRecordSpace(settings),
    })),
    memberSpaces,
    selected.spaceId,
  )
  return { space: selected, projectNames }
}

export async function commandSpaceProjects(): Promise<Set<string> | undefined> {
  return (await commandSpaceSelection())?.projectNames
}
