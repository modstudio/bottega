import { expect } from 'bun:test'
import { recordApiClientOver } from './record-api-client.ts'
import type { RecordClientRequest } from './record-api-client-paths.ts'

export async function assertRecordIdPathsEncoded(): Promise<void> {
  const hostileId = 'abc/../../v1/spaces?x=1#frag'
  const encoded = encodeURIComponent(hostileId)
  const paths: string[] = []
  const request = (async (path: string) => {
    paths.push(path)
    if (path.endsWith('/revisions')) return { items: [] }
    return { id: 'doc', revisionId: 'revision' }
  }) as RecordClientRequest
  const transport = (async (input: RequestInfo | URL) => {
    const request = input instanceof Request ? input : new Request(input)
    paths.push(new URL(request.url).pathname)
    return Response.json({ id: 'public-doc' })
  }) as typeof fetch
  const client = recordApiClientOver(request, {
    transport,
    origin: () => 'https://api.example.test',
  })
  const destination = { destinationSpaceId: 'space' }

  await client.getPublicDoc(hostileId)
  await client.getDoc(hostileId)
  await client.getDocRevision(hostileId)
  await client.listRevisions(hostileId)
  await client.deleteDoc(hostileId, { reason: 'test', author: 'tester' }, destination)
  await client.consumeDoc(hostileId, { reason: 'test', author: 'tester' }, destination)
  await client.restoreDoc(
    hostileId,
    { revisionId: 'revision', reason: 'test', author: 'tester' },
    destination,
  )
  await client.renameProjectSubject(
    { project: 'project', id: hostileId, name: 'Renamed' },
    destination,
  )
  await client.defineProjectSubject(
    { project: 'project', id: hostileId, definition: 'Defined.' },
    destination,
  )
  await client.retireProjectSubject({ project: 'project', id: hostileId }, destination)

  expect(paths).toEqual([
    `/public/v1/docs/${encoded}`,
    `/v1/docs/${encoded}`,
    `/v1/doc-revisions/${encoded}`,
    `/v1/docs/${encoded}/revisions`,
    `/v1/docs/${encoded}`,
    `/v1/docs/${encoded}/consume`,
    `/v1/docs/${encoded}/restore`,
    `/v1/subjects/${encoded}/rename`,
    `/v1/subjects/${encoded}/define`,
    `/v1/subjects/${encoded}/retire`,
  ])
  expect(
    paths.every((path) => !path.includes('../') && !path.includes('?') && !path.includes('#')),
  ).toBe(true)
}
