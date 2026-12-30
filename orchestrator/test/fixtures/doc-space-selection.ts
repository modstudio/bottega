import { newRecordId } from '../../../shared/record-id.ts'
import { type RecordApiClient, RecordApiRequestError } from '../../src/record/record-api-client.ts'
import type { RecordDocRevision } from '../../src/record/record-doc-mapping.ts'
import { createMemoryRecordApiClient, installRecordApiClient } from './record-api.ts'

export type HostedRow = Record<string, unknown> & { id: string; spaceId: string }

export const hostedRow = (spaceId: string, spaceName: string): HostedRow => ({
  id: newRecordId(),
  spaceId,
  spaceName,
  scope: 'global',
  subject: null,
  owner: null,
  slug: 'remote-global',
  title: 'Remote global',
  body: 'Hosted outside the active space.',
  delivery: 'demand',
  audiences: ['technical'],
  status: 'current',
  kind: 'working',
  position: 0,
  featured: false,
  latestRevisionId: newRecordId(),
  createdAt: '2026-11-27T00:00:00.000Z',
  updatedAt: '2026-11-27T00:00:00.000Z',
})

export function installHostedRows(initial: HostedRow[], overrides: Partial<RecordApiClient> = {}) {
  let rows = [...initial]
  let reads = 0
  let identities = 0
  const destinations: (string | undefined)[] = []
  const deletes: Array<{ id: string; destination: string }> = []
  const memory = createMemoryRecordApiClient()
  installRecordApiClient({
    ...memory,
    whoami: async () => {
      identities++
      return {
        user: { id: 'user-a' },
        activeSpaceId: 'personal-space',
        personalSpaceId: 'personal-space',
        memberships: [
          { space_id: 'personal-space', slug: 'Personal', permission: 'write' },
          { space_id: 'team-space', slug: 'Team docs', permission: 'write' },
        ],
      }
    },
    listDocs: async (query, destination) => {
      reads++
      destinations.push(destination?.destinationSpaceId)
      return {
        items: rows
          .filter((row) => query.includeDeleted || !row.deletedAt)
          .filter((row) => query.scope === undefined || row.scope === query.scope)
          .filter((row) => query.subject === undefined || row.subject === query.subject)
          .filter((row) => query.slug === undefined || row.slug === query.slug)
          .filter(
            (row) =>
              query.acrossReadableSpaces ||
              destination?.destinationSpaceId === undefined ||
              row.spaceId === destination.destinationSpaceId,
          )
          .slice(0, query.limit),
        nextCursor: null,
      }
    },
    getDoc: async (id, destination) => {
      const row = rows.find(
        (row) => row.id === id && row.spaceId === destination?.destinationSpaceId,
      )
      if (!row) throw new RecordApiRequestError('no document', 'refused', 404)
      return row
    },
    deleteDoc: async (id, _input, destination) => {
      deletes.push({ id, destination: destination.destinationSpaceId })
      rows = rows.filter((row) => row.id !== id)
      return { id, revisionId: newRecordId() }
    },
    ...overrides,
  } satisfies RecordApiClient)
  return {
    deletes,
    destinations,
    identities: () => identities,
    reads: () => reads,
    rows: () => rows,
  }
}

export function hostedRevision(row: HostedRow): RecordDocRevision {
  return {
    id: String(row.latestRevisionId),
    docId: row.id,
    scope: 'global',
    subject: null,
    owner: null,
    slug: String(row.slug),
    op: 'create',
    title: String(row.title),
    body: String(row.body),
    withheldForAudience: false,
    delivery: 'demand',
    audiences: ['technical'],
    parentId: null,
    position: 0,
    featured: false,
    status: 'current',
    kind: 'working',
    form: null,
    articleSubject: null,
    relatedSubjects: [],
    sourceFiles: [],
    checkedAgainstCommit: null,
    summary: null,
    replacementSlug: null,
    author: 'fixture',
    authorName: null,
    reason: 'Fixture revision',
    sessionId: null,
    at: String(row.createdAt),
  }
}
