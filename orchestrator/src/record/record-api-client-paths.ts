// concern: record-api-client
/** Builds project-bearing record request bodies and paths without transport state. */

import type { DocAudience } from '../../../shared/docs.ts'
import { RECORD_PROJECTS_PAGE_LIMIT } from '../../../shared/record-paging-contract.ts'
import {
  type RecordProject,
  RecordProjectsPageSchema,
} from '../../../shared/record-project-contract.ts'
import type { RecordProjectPurgeResult } from './record-project-purge-contract.ts'

export const RECORD_CONTEXT_ITEMS_ROUTE = '/v1/context-items'
export const RECORD_SPACE_AGENTS_ROUTE = '/v1/space-agents'
export const RECORD_CONTEXT_ITEM_HOLDERS_ROUTE = '/v1/context-items/holders'
export const CONTEXT_ITEM_HOLDER_BATCH_LIMIT = 100

export const recordPathSegment = (id: string): string => encodeURIComponent(id)

export type RecordRequestDestination = { destinationSpaceId?: string }
export type RecordWriteDestination = { destinationSpaceId: string }
export type RecordApiAuthentication = {
  token(): string | null
  tokenAsync(signal: AbortSignal): Promise<string | null>
}
export type RecordBoardStreamSource = {
  read(): Promise<Uint8Array | null>
}
export type RecordBoardStreamOpen =
  | { kind: 'stream'; source: RecordBoardStreamSource; close: () => void }
  | { kind: 'unauthorized' }
  | { kind: 'error'; reason: string }
export type RecordDocOrderInput = {
  scope: string
  subject: string | null
  parentId: string | null
  orderedIds: string[]
}

export type RecordDocReadMethod =
  | 'searchDocs'
  | 'listDocs'
  | 'getDoc'
  | 'getDocRevision'
  | 'listRevisions'
export type RecordDocWriteMethod =
  | 'upsertDoc'
  | 'reorderDocs'
  | 'applySettingsPermission'
  | 'applySettingsAutoMode'
  | 'importDoc'
  | 'importCanon'
  | 'deleteDoc'
  | 'consumeDoc'
  | 'restoreDoc'
  | 'renameSubject'
export type RecordProjectSubjectMethod =
  | 'listProjectSubjects'
  | 'addProjectSubject'
  | 'renameProjectSubject'
  | 'defineProjectSubject'
  | 'reorderProjectSubjects'
  | 'retireProjectSubject'
export type RecordIdentityAndSpaceMethod =
  | 'createOrganization'
  | 'deleteTrialSpace'
  | 'deleteSpace'
  | 'setActiveOrganization'
  | 'listInvitations'
  | 'acceptInvitation'
  | 'inviteMember'
  | 'removeMember'
export type RecordBoardWatchMethod = 'openBoardStream'
export type ProjectIdentityClient = {
  upsertProject(
    input: {
      id: string
      name: string
      path: string
      stack: string | null
      canon: boolean
      settings: Record<string, unknown>
      retiredAt: string | null
      expectedRevision?: number | null
    },
    destination: RecordWriteDestination,
  ): Promise<{ id: string; name: string; revision?: number }>
  listProjects(destination: RecordWriteDestination): Promise<RecordProject[]>
  retireProject(
    id: string,
    destination: RecordWriteDestination,
  ): Promise<{ name: string; revision?: number }>
  purgeProject(
    id: string,
    confirmation: string,
    destination: RecordWriteDestination,
  ): Promise<RecordProjectPurgeResult>
}

export type RecordClientRequest = <T>(
  path: string,
  init?: RequestInit & {
    schema?: (body: unknown) => T
    acceptedError?: { status: number; schema: (body: unknown) => T }
    destinationSpaceId?: string
  },
) => Promise<T>

export async function listDocRevisionsRequest(
  id: string,
  destination: RecordRequestDestination | undefined,
  request: RecordClientRequest,
): Promise<Record<string, unknown>[]> {
  const body = await request<{ items?: Record<string, unknown>[] }>(
    `/v1/docs/${recordPathSegment(id)}/revisions`,
    destination,
  )
  return Array.isArray(body) ? body : (body.items ?? [])
}

export function subjectMutationBody(
  input: { project: string; projectId?: string | null },
  change: Record<string, string>,
): string {
  return JSON.stringify({ project: input.project, projectId: input.projectId, ...change })
}

export type BoardClaimListOptions = {
  openOnly?: boolean
  subjectKind?: 'task'
  subjectValues?: string[]
  holderSession?: string
  limit?: number
  after?: string
  signal?: AbortSignal
}

export function boardClaimListPath(
  project: string,
  projectId?: string | null,
  options?: BoardClaimListOptions,
): string {
  const search = new URLSearchParams({ project })
  if (projectId) search.set('projectId', projectId)
  if (options?.openOnly) search.set('openOnly', 'true')
  if (options?.subjectKind) search.set('subjectKind', options.subjectKind)
  for (const value of options?.subjectValues ?? []) search.append('subjectValue', value)
  if (options?.holderSession) search.set('holderSession', options.holderSession)
  if (options?.limit) search.set('limit', String(options.limit))
  if (options?.after) search.set('after', options.after)
  return `/v1/board/claims?${search}`
}

export function lensCataloguePath(
  table: string,
  query: { limit?: number; cursor?: string },
): string {
  const search = new URLSearchParams()
  if (query.limit) search.set('limit', String(query.limit))
  if (query.cursor) search.set('cursor', query.cursor)
  const suffix = search.toString()
  return `/v1/lens-catalogue/${encodeURIComponent(table)}${suffix ? `?${suffix}` : ''}`
}

export function workflowCataloguePath(
  table: string,
  query: { limit?: number; cursor?: string },
): string {
  const search = new URLSearchParams()
  if (query.limit) search.set('limit', String(query.limit))
  if (query.cursor) search.set('cursor', query.cursor)
  const suffix = search.toString()
  return `/v1/workflow-catalogue/${encodeURIComponent(table)}${suffix ? `?${suffix}` : ''}`
}

export function docSearchParams(query: {
  q: string
  scope?: string
  subject?: string | null
  audience?: DocAudience
  acrossReadableSpaces?: boolean
}): string {
  const search = new URLSearchParams({ q: query.q })
  if (query.scope) search.set('scope', query.scope)
  if (query.subject !== undefined) search.set('subject', query.subject ?? '')
  if (query.audience) search.set('audience', query.audience)
  if (query.acrossReadableSpaces) search.set('acrossReadableSpaces', 'true')
  return search.toString()
}

export function projectIdentityClient(request: RecordClientRequest): ProjectIdentityClient {
  return {
    upsertProject: (input, destination) =>
      request<{ id: string; name: string; revision?: number }>('/v1/projects', {
        method: 'PUT',
        body: JSON.stringify(input),
        ...destination,
      }),
    listProjects: async (destination) => {
      const items: RecordProject[] = []
      let after: string | null = null
      do {
        const search = new URLSearchParams({
          spaceId: destination.destinationSpaceId,
          limit: String(RECORD_PROJECTS_PAGE_LIMIT),
        })
        if (after) search.set('after', after)
        const page = await request(`/v1/projects/page?${search}`, {
          ...destination,
          schema: (body) => RecordProjectsPageSchema.parse(body),
        })
        items.push(...page.items)
        after = page.nextCursor
      } while (after)
      return items
    },
    retireProject: (id, destination) =>
      request<{ name: string; revision: number }>(`/v1/projects/${encodeURIComponent(id)}/retire`, {
        method: 'POST',
        ...destination,
      }),
    purgeProject: (id, confirmation, destination) =>
      request<RecordProjectPurgeResult>(`/v1/projects/${encodeURIComponent(id)}/purge`, {
        method: 'POST',
        body: JSON.stringify({ confirmation }),
        ...destination,
      }),
  }
}
