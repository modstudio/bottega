import { expect, test } from 'bun:test'
import { Hono } from 'hono'
import { registerRecordBoardReachRoute } from './record-api-board-reach.ts'
import type { RecordIdentity } from './record-auth.ts'

const contractRoutes = ['GET /v1/board/reach'] as const

const identity: RecordIdentity = {
  user: { id: crypto.randomUUID(), email: 'reach@example.test' },
  personalSpaceId: crypto.randomUUID(),
  activeSpaceId: null,
  memberships: [
    {
      space_id: crypto.randomUUID(),
      name: 'Reach',
      slug: 'reach',
      role: 'owner',
      permission: 'write',
    },
  ],
}

test('board reach route validates paging and binds the caller tenant', async () => {
  const app = new Hono<{ Variables: { identity: RecordIdentity } }>()
  let received: Record<string, unknown> | undefined
  app.use('*', async (context, next) => {
    context.set('identity', identity)
    await next()
  })
  registerRecordBoardReachRoute(
    app as never,
    {
      recordUrl: 'postgres://record.test/record',
      listBoardReach: async (input) => {
        received = input
        return { items: [], nextCursor: null }
      },
    },
    {
      noSpace: () => new Response(null, { status: 403 }),
      writeError: (_context, error) => {
        throw error
      },
    },
  )

  const path = contractRoutes[0].slice('GET '.length)
  expect((await app.request(`${path}?since=bad&limit=101`)).status).toBe(400)
  const response = await app.request(
    `${path}?since=${encodeURIComponent('2026-12-09T00:00:00.000Z')}&limit=25`,
  )
  expect(response.status).toBe(200)
  expect(received).toMatchObject({
    url: 'postgres://record.test/record',
    userId: identity.user.id,
    spaceId: identity.personalSpaceId,
    spaceIds: identity.memberships.map((row) => row.space_id),
    since: '2026-12-09T00:00:00.000Z',
    limit: 25,
  })
})
