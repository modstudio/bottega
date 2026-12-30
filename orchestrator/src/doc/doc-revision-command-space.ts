// concern: ownership of a directly addressed document revision
import type { RecordSpaceMembership } from '../../../shared/record-space-membership.ts'
import { requireRequestedRecordSpace } from '../../../shared/record-write-space.ts'
import { recordApiClient } from '../record/record-api-client.ts'
import { isMissingHostedDoc } from './doc-hosted-client.ts'
import { mapHostedDocRevisions } from './doc-hosted-history.ts'

export const unknownDocRevisionSpace = () =>
  new Error('could not establish the document revision space; retry without --space')

export async function readOwnedHostedDocRevision(
  id: string,
  owner: string | null,
  requested: string,
  memberships: RecordSpaceMembership[],
) {
  const selected = requireRequestedRecordSpace(requested, memberships)
  const client = recordApiClient()
  for (const space of [
    selected,
    ...memberships.filter((row) => row.spaceId !== selected.spaceId),
  ]) {
    const destination = { destinationSpaceId: space.spaceId }
    const revision = await client.getDocRevision(id, destination).catch((error) => {
      if (isMissingHostedDoc(error)) return null
      throw error
    })
    if (!revision || revision.owner !== owner) continue
    const document = await client.getDoc(revision.docId, destination).catch((error) => {
      if (isMissingHostedDoc(error)) return null
      throw error
    })
    if (typeof document?.spaceId !== 'string') throw unknownDocRevisionSpace()
    requireRequestedRecordSpace(requested, memberships, { kind: 'space', value: document.spaceId })
    return mapHostedDocRevisions([revision])[0] ?? null
  }
  return null
}
