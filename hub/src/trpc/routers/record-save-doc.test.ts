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

function caller() {
  process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
  const writes: string[] = []
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (init?.method === 'PUT' && String(input).includes('/v1/docs')) {
      writes.push(String(input))
      return Response.json({ id: revisionId, revisionId })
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

function save(delivery: 'inject' | 'demand', bytes: number) {
  return {
    spaceId,
    scope: 'job',
    subject: 'understand',
    slug: 'note',
    title: 'Note',
    body: 'x'.repeat(bytes),
    delivery,
    reason: 'test',
    expectedRevision: revisionId,
  }
}

test('a hub save refuses an oversized inject doc and never writes it', async () => {
  const { api, writes } = caller()
  await expect(api.saveDoc(save('inject', MAX_INJECT_DOC_BYTES + 1))).rejects.toMatchObject({
    code: 'BAD_REQUEST',
    message: expect.stringContaining('shorten the document or set delivery to on demand'),
  })
  expect(writes).toEqual([])
})

test('a hub save writes an oversized demand doc and a small inject doc', async () => {
  const { api, writes } = caller()
  await api.saveDoc(save('demand', MAX_INJECT_DOC_BYTES + 1))
  await api.saveDoc(save('inject', MAX_INJECT_DOC_BYTES))
  expect(writes.length).toBe(2)
})
