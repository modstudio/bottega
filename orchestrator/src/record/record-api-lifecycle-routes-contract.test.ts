import { expect, test } from 'bun:test'
import { Hono } from 'hono'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { registerRecordLifecycleRoutes } from './record-api-lifecycle-routes.ts'
import type { LifecycleChangeRecord } from './record-lifecycle.ts'

const contractRoutes = [
  'GET /v1/lifecycle/changes',
  'GET /v1/lifecycle/changes/:id',
  'GET /v1/lifecycle/changes/:id/attempts',
  'POST /v1/lifecycle/changes',
  'POST /v1/lifecycle/changes/:id/attempts',
  'POST /v1/lifecycle/changes/:id/lease',
  'POST /v1/lifecycle/changes/:id/lease/release',
  'POST /v1/lifecycle/changes/:id/lease/renew',
] as const

const changeId = crypto.randomUUID()
const projectId = crypto.randomUUID()
const change: LifecycleChangeRecord = {
  id: changeId,
  projectId,
  taskKey: 'DEV-2906',
  attempt: 1,
  mode: 'default',
  currentStage: 'open',
  outcome: null,
  ownerSession: 'session',
  ownerMachine: 'machine',
  leaseUntil: new Date(Date.now() + 60_000).toISOString(),
  epoch: 1,
  createdAt: new Date(0).toISOString(),
  updatedAt: new Date(0).toISOString(),
}

function app(stale = false) {
  const app = new Hono()
  let listedSpace = ''
  registerRecordLifecycleRoutes(
    app as never,
    {
      openLifecycleChange: async () => change,
      listLifecycleChanges: async (input) => {
        listedSpace = input.spaceId
        return input.spaceId === 'space-a' ? [change] : []
      },
      getLifecycleChange: async () => change,
      listLifecycleAttempts: async () => [],
      takeLifecycleLease: async () => (stale ? null : { epoch: 1, leaseUntil: change.leaseUntil }),
      renewLifecycleLease: async () => (stale ? null : change.leaseUntil),
      releaseLifecycleLease: async () => !stale,
      writeLifecycleAttempt: async () => null,
    },
    {
      scope: () => ({
        url: 'postgres://record.test/db',
        userId: 'user-a',
        spaceId: 'space-a',
        spaceIds: ['space-a'],
      }),
      noSpace: () => new Response(null, { status: 403 }),
      writeError: (_context, error) => {
        throw error
      },
    },
  )
  return { app, listedSpace: () => listedSpace }
}

test('lifecycle routes keep reads bounded and tenant scoped', async () => {
  const fixture = app()
  const list = await fixture.app.request(`/v1/lifecycle/changes?projectId=${projectId}&limit=1`)
  expect(list.status).toBe(200)
  expect(fixture.listedSpace()).toBe('space-a')
  expect((await list.json()) as object).toMatchObject({ items: [change] })
  expect((await fixture.app.request(`/v1/lifecycle/changes/${changeId}`)).status).toBe(200)
  expect(
    (await fixture.app.request(`/v1/lifecycle/changes/${changeId}/attempts?limit=1`)).status,
  ).toBe(200)
})

test('lifecycle writes expose every route and stale fencing returns the show remedy', async () => {
  const fixture = app(true)
  const json = { 'content-type': 'application/json' }
  expect(
    (
      await fixture.app.request('/v1/lifecycle/changes', {
        method: 'POST',
        headers: json,
        body: JSON.stringify({ projectId, taskKey: 'DEV-2906', mode: 'default' }),
      })
    ).status,
  ).toBe(201)
  for (const [suffix, body] of [
    ['/lease', { session: 'session', machine: 'machine', ttlSeconds: 30 }],
    ['/lease/renew', { session: 'session', epoch: 0, ttlSeconds: 30 }],
    ['/lease/release', { session: 'session', epoch: 0 }],
    ['/attempts', { session: 'session', epoch: 0, stage: 'open', attempt: 1, status: 'running' }],
  ] as const) {
    const response = await fixture.app.request(`/v1/lifecycle/changes/${changeId}${suffix}`, {
      method: 'POST',
      headers: json,
      body: JSON.stringify(body),
    })
    expect(response.status).toBe(409)
    expect((await response.json()) as object).toMatchObject({
      remedy: `${PLATFORM_SLUG} change show DEV-2906`,
    })
  }
  expect(contractRoutes).toHaveLength(8)
})
