import { afterEach, expect, test } from 'bun:test'
import { MAX_INJECT_DOC_BYTES } from '../../../../shared/inject-doc-size.ts'
import { recordRouter } from './record.ts'

const originalFetch = globalThis.fetch
const originalRecordApiUrl = process.env.BOTTEGA_RECORD_API_URL
const spaceId = '01990000-0000-7000-8000-000000000001'
const userId = '01990000-0000-7000-8000-000000000002'
const revisionId = '01990000-0000-7000-8000-000000000003'

afterEach(() => {
  globalThis.fetch = originalFetch
  if (originalRecordApiUrl === undefined) delete process.env.BOTTEGA_RECORD_API_URL
  else process.env.BOTTEGA_RECORD_API_URL = originalRecordApiUrl
})

function storedDoc(delivery: 'inject' | 'demand') {
  return {
    id: '01990000-0000-7000-8000-0000000000d1',
    spaceId,
    spaceName: 'Space',
    scope: 'job',
    subject: 'understand',
    owner: null,
    slug: 'note',
    title: 'Note',
    body: 'Body.',
    summary: 'Body.',
    summarySource: 'derived',
    delivery,
    audiences: ['technical'],
    kind: 'working',
    projectName: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
    deletedAt: null,
  }
}

function caller(stored?: 'inject' | 'demand') {
  process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
  const writes: string[] = []
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    if (init?.method === 'PUT' && url.includes('/v1/docs')) {
      writes.push(url)
      return Response.json({ id: revisionId, revisionId })
    }
    if (url.includes('/v1/docs')) {
      return Response.json({ items: stored ? [storedDoc(stored)] : [], nextCursor: null })
    }
    return Response.json({
      user: { id: userId },
      activeSpaceId: spaceId,
      personalSpaceId: null,
      memberships: [{ space_id: spaceId, slug: 'acme', permission: 'write' }],
    })
  }) as unknown as typeof fetch
  return { api: recordRouter.createCaller({ authorization: 'Bearer token' }), writes }
}

function save(delivery: 'inject' | 'demand' | undefined, bytes: number) {
  return {
    spaceId,
    scope: 'job',
    subject: 'understand',
    slug: 'note',
    title: 'Note',
    body: 'x'.repeat(bytes),
    ...(delivery ? { delivery } : {}),
    reason: 'test',
    expectedRevision: revisionId,
  }
}

const refusal = {
  code: 'BAD_REQUEST',
  message: expect.stringContaining('shorten the document or set delivery to on demand'),
}

test('a hub save with delivery omitted refuses an oversized body over a stored inject doc', async () => {
  const { api, writes } = caller('inject')
  await expect(api.saveDoc(save(undefined, MAX_INJECT_DOC_BYTES + 1))).rejects.toMatchObject(
    refusal,
  )
  expect(writes).toEqual([])
})

test('a hub save with delivery omitted writes an oversized body over a stored demand doc', async () => {
  const { api, writes } = caller('demand')
  await api.saveDoc(save(undefined, MAX_INJECT_DOC_BYTES + 1))
  expect(writes.length).toBe(1)
})

test('a hub save with delivery omitted and no stored doc is a new inject doc and is refused', async () => {
  const { api, writes } = caller()
  await expect(api.saveDoc(save(undefined, MAX_INJECT_DOC_BYTES + 1))).rejects.toMatchObject(
    refusal,
  )
  expect(writes).toEqual([])
})

test('a hub save with an explicit delivery refuses an oversized inject doc and never writes it', async () => {
  const { api, writes } = caller()
  await expect(api.saveDoc(save('inject', MAX_INJECT_DOC_BYTES + 1))).rejects.toMatchObject(refusal)
  expect(writes).toEqual([])
})

test('a hub save writes an oversized demand doc and a small inject doc', async () => {
  const { api, writes } = caller()
  await api.saveDoc(save('demand', MAX_INJECT_DOC_BYTES + 1))
  await api.saveDoc(save('inject', MAX_INJECT_DOC_BYTES))
  expect(writes.length).toBe(2)
})
