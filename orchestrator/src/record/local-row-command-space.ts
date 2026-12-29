// concern: local row command ownership
/** Resolves the project or personal space of locally stored evidence for CLI commands. */
import type { Database } from 'bun:sqlite'
import { requestedSpace } from '../../../shared/command-space.ts'
import { recordSpaceMembership } from '../../../shared/record-space-membership.ts'
import {
  type RecordWriteOwner,
  requestedRecordWriteSpace,
  requireRequestedRecordSpace,
} from '../../../shared/record-write-space.ts'
import { declaredRecordSpace } from '../project/declared-record-space.ts'
import { projects } from '../project/projects.ts'
import { commandSpaceIdentity } from './record-command-space.ts'

export async function localRowCommandSpace(database?: Database) {
  const requested = requestedSpace()
  if (requested === undefined) return
  const identity = await commandSpaceIdentity()
  const selected = requireRequestedRecordSpace(requested, identity.memberships)
  const registered = [...projects({}, database), ...projects({ retired: true }, database)]
  const projectById = new Map(registered.map((project) => [project.recordId, project]))
  const facts = {
    ...identity,
    declaredSpaces: Object.fromEntries(
      registered.map(({ name, settings }) => [name, declaredRecordSpace(settings)]),
    ),
  }
  return {
    ...selected,
    includesPersonal: identity.personalSpaceId === selected.spaceId,
    projectIds: registered
      .filter(
        ({ name }) =>
          recordSpaceMembership(facts.declaredSpaces[name] ?? '', identity.memberships)?.spaceId ===
          selected.spaceId,
      )
      .map(({ recordId }) => recordId),
    check(projectRecordId: string | null) {
      const project = projectRecordId === null ? null : projectById.get(projectRecordId)
      if (projectRecordId !== null && !project)
        throw new Error('the owning project is unavailable; retry without --space')
      const owner: RecordWriteOwner = project
        ? { kind: 'project', name: project.name }
        : { kind: 'personal' }
      const decision = requestedRecordWriteSpace(owner, requested, facts)
      if ('remedy' in decision) throw new Error(decision.remedy)
    },
  }
}
