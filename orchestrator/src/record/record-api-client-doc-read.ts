// concern: record-api-client
/** Builds hosted document read requests and paths. */

import type { RecordApiClient } from './record-api-client.ts'
import {
  docSearchParams,
  type RecordClientRequest,
  type RecordDocReadMethod,
  recordPathSegment,
} from './record-api-client-paths.ts'

export function recordDocReadClient(
  request: RecordClientRequest,
): Pick<RecordApiClient, RecordDocReadMethod> {
  const listRevisions: RecordApiClient['listRevisions'] = async (id, destination) => {
    const body = await request<{ items?: Record<string, unknown>[] }>(
      `/v1/docs/${recordPathSegment(id)}/revisions`,
      destination,
    )
    return Array.isArray(body) ? body : (body.items ?? [])
  }
  return {
    searchDocs: (query) => request(`/v1/docs/search?${docSearchParams(query)}`),
    listDocs: (query, destination) => {
      const search = new URLSearchParams()
      if (query.scope) search.set('scope', query.scope)
      if (query.subject !== undefined) search.set('subject', query.subject ?? '')
      if (query.slug !== undefined) search.set('slug', query.slug)
      if (query.owner !== undefined) search.set('owner', query.owner ?? '')
      if (query.audience) search.set('audience', query.audience)
      if (query.status) search.set('status', query.status)
      if (query.delivery) search.set('delivery', query.delivery)
      if (query.kind) search.set('kind', query.kind)
      if (query.updatedSince) search.set('updatedSince', query.updatedSince)
      if (query.limit) search.set('limit', String(query.limit))
      if (query.cursor) search.set('cursor', query.cursor)
      if (query.includeDeleted) search.set('includeDeleted', 'true')
      if (query.acrossReadableSpaces) search.set('acrossReadableSpaces', 'true')
      for (const prefix of query.frontmatterOnly ?? []) search.append('frontmatterOnly', prefix)
      const suffix = search.toString()
      return request(`/v1/docs${suffix ? `?${suffix}` : ''}`, destination)
    },
    getDoc: (id, destination) => request(`/v1/docs/${recordPathSegment(id)}`, destination),
    getDocRevision: (id, destination) =>
      request(`/v1/doc-revisions/${recordPathSegment(id)}`, destination),
    listRevisions,
  }
}
