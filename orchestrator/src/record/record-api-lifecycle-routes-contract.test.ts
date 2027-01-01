import { expect, test } from 'bun:test'
import { Hono } from 'hono'
import { PLATFORM_NAME, PLATFORM_SLUG } from '../../../shared/brand.ts'
import type {
  KeyedLifecycleChangeRecord,
  LifecycleClaimWriteResult,
  LifecycleResourceWriteResult,
} from '../../../shared/lifecycle-contract.ts'
import { unpinnedFlow } from '../../test/fixtures/record-api-lifecycle.ts'
import { registerRecordLifecycleRoutes } from './record-api-lifecycle-routes.ts'

const contractRoutes = [
  'GET /v1/lifecycle/changes',
  'GET /v1/lifecycle/flows',
  'GET /v1/lifecycle/changes/:id',
  'GET /v1/lifecycle/changes/:id/attempts',
  'GET /v1/lifecycle/changes/:id/obligations',
  'GET /v1/lifecycle/changes/:id/step-texts',
  'POST /v1/lifecycle/changes/:id/moves',
  'GET /v1/lifecycle/changes/:id/resources',
  'GET /v1/lifecycle/stage-failures',
  'GET /v1/lifecycle/resources/:id/claims',
  'POST /v1/lifecycle/changes',
  'POST /v1/lifecycle/flows',
  'POST /v1/lifecycle/plans/convert',
  'POST /v1/lifecycle/flows/:id/current',
  'POST /v1/lifecycle/flows/:id/task',
  'POST /v1/lifecycle/changes/:id/attempts',
  'POST /v1/lifecycle/changes/:id/close',
  'POST /v1/lifecycle/changes/:id/resources',
  'POST /v1/lifecycle/changes/:id/lease',
  'POST /v1/lifecycle/changes/:id/lease/release',
  'POST /v1/lifecycle/changes/:id/lease/renew',
  'POST /v1/lifecycle/resources/:id/observation',
  'POST /v1/lifecycle/resources/:id/claims',
  'POST /v1/lifecycle/claims/:id/clear',
] as const

const changeId = crypto.randomUUID()
const projectId = crypto.randomUUID()
const change: KeyedLifecycleChangeRecord = {
  id: changeId,
  projectId,
  taskKey: 'DEV-2906',
  attempt: 1,
  mode: 'default',
  number: null,
  kind: null,
  currentAt: null,
  currentStage: 'open',
  outcome: null,
  ownerSession: 'session',
  ownerMachine: 'machine',
  leaseUntil: new Date(Date.now() + 60_000).toISOString(),
  epoch: 1,
  createdAt: new Date(0).toISOString(),
  updatedAt: new Date(0).toISOString(),
}

type MutationMethod =
  | 'takeLifecycleLease'
  | 'renewLifecycleLease'
  | 'releaseLifecycleLease'
  | 'writeLifecycleAttempt'

function app(
  stale = false,
  failureMethod?: MutationMethod,
  observationResult: LifecycleResourceWriteResult = { kind: 'fenced' },
  claimResult: LifecycleClaimWriteResult = { kind: 'not-found', changeId: null, machine: null },
) {
  const app = new Hono()
  let listedSpace = ''
  let failedAfterLand = false
  let openOnly = false
  registerRecordLifecycleRoutes(
    app as never,
    {
      closeLifecycleChange: async ({ outcome, spaceId }) =>
        outcome === 'abandoned'
          ? { kind: 'resources-left', resources: ['tree /trees/work'], taskKey: change.taskKey }
          : spaceId === 'space-a'
            ? { kind: 'ok' }
            : { kind: 'not-found' },
      openLifecycleChange: async ({ taskKey }) =>
        taskKey === 'DEV-1' ? { kind: 'task-has-flow', number: 12 } : { kind: 'ok', change },
      openLifecycleFlow: async () => ({
        ...change,
        number: 12,
        taskKey: null,
        currentStage: 'explore',
      }),
      assignLifecycleFlow: async () => ({ kind: 'task-has-flow', number: 12 }),
      makeLifecycleFlowCurrent: async () => ({ kind: 'fenced' }),
      listLifecycleFlows: async () => [],
      listLifecycleChanges: async (input) => {
        listedSpace = input.spaceId
        failedAfterLand = input.failedAfterLand ?? false
        openOnly = input.open ?? false
        return input.spaceId === 'space-a' ? [change] : []
      },
      listLifecycleStageFailures: async () => [{ stage: 'release', failed: 2 }],
      getLifecycleChange: async () => ({ ...change, ...unpinnedFlow }),
      listLifecycleAttempts: async () => [],
      listLifecycleObligations: async () => [],
      listLifecycleStepTexts: async () => [],
      convertLifecyclePlan: async () => ({ action: 'skip', reason: 'fixture' }),
      moveLifecycleFlow: async () => ({
        change: {
          ...change,
          ...unpinnedFlow,
        },
        attempt: null,
      }),
      listLifecycleResources: async () => [],
      listLifecycleClaims: async () => [],
      takeLifecycleLease: async () => {
        if (failureMethod === 'takeLifecycleLease') throw new Error('database unavailable')
        return stale ? null : { epoch: 1, leaseUntil: change.leaseUntil }
      },
      renewLifecycleLease: async () => {
        if (failureMethod === 'renewLifecycleLease') throw new Error('database unavailable')
        return stale ? null : change.leaseUntil
      },
      releaseLifecycleLease: async () => {
        if (failureMethod === 'releaseLifecycleLease') throw new Error('database unavailable')
        return !stale
      },
      writeLifecycleAttempt: async () => {
        if (failureMethod === 'writeLifecycleAttempt') throw new Error('database unavailable')
        return null
      },
      writeLifecycleResourceIntent: async () => ({ kind: 'fenced' }),
      writeLifecycleResourceObservation: async () => observationResult,
      takeLifecycleClaim: async () => claimResult,
      clearLifecycleClaim: async () => claimResult,
    },
    {
      scope: () => ({
        url: 'postgres://record.test/db',
        userId: 'user-a',
        spaceId: 'space-a',
        spaceIds: ['space-a'],
      }),
      noSpace: () => new Response(null, { status: 403 }),
      writeError: (context, error) =>
        context.json({ mapped: error instanceof Error ? error.message : String(error) }, 503),
    },
  )
  return {
    app,
    listedSpace: () => listedSpace,
    failedAfterLand: () => failedAfterLand,
    openOnly: () => openOnly,
  }
}

test('claim routes accept attempts only and name the lifecycle reconciler remedy', async () => {
  const resourceId = crypto.randomUUID()
  const json = { 'content-type': 'application/json' }
  const sessionClaim = await app().app.request(`/v1/lifecycle/resources/${resourceId}/claims`, {
    method: 'POST',
    headers: json,
    body: JSON.stringify({ holder_kind: 'session', holder_id: 'session', machine: 'machine' }),
  })
  expect(sessionClaim.status).toBe(422)

  const missing = await app().app.request(`/v1/lifecycle/resources/${resourceId}/claims`, {
    method: 'POST',
    headers: json,
    body: JSON.stringify({ holder_kind: 'attempt', holder_id: 'run', machine: 'machine' }),
  })
  expect(missing.status).toBe(404)
  expect((await missing.json()) as object).toMatchObject({
    remedy: `${PLATFORM_SLUG} change reconcile <change id>`,
  })

  const wrongMachine = await app(
    false,
    undefined,
    { kind: 'fenced' },
    {
      kind: 'wrong-machine',
      changeId,
      machine: 'owner-machine',
    },
  ).app.request(`/v1/lifecycle/resources/${resourceId}/claims`, {
    method: 'POST',
    headers: json,
    body: JSON.stringify({ holder_kind: 'attempt', holder_id: 'run', machine: 'machine' }),
  })
  expect(wrongMachine.status).toBe(409)
  expect((await wrongMachine.json()) as object).toMatchObject({
    remedy: `run ${PLATFORM_SLUG} change reconcile ${changeId} on owner-machine`,
  })
})

test('child resource intents require a non-empty name at the route edge', async () => {
  const response = await app().app.request(`/v1/lifecycle/changes/${changeId}/resources`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      session: 'session',
      epoch: 1,
      machine: 'machine',
      kind: 'ports',
      parentId: crypto.randomUUID(),
      desired: 'present',
      observed: 'unknown',
    }),
  })
  expect(response.status).toBe(422)
  expect(await response.json()).toEqual({
    error: 'a child lifecycle resource intent requires a non-empty name',
    remedy: `supply the child name and retry ${PLATFORM_SLUG} change reconcile`,
  })
})

test('a held lease take names its holder and expiry without changing fenced writes', async () => {
  const response = await app(true).app.request(`/v1/lifecycle/changes/${changeId}/lease`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ session: 'other-session', machine: 'machine', ttlSeconds: 30 }),
  })
  expect(response.status).toBe(409)
  expect(await response.json()).toEqual({
    error: 'lifecycle lease is held by another session',
    code: 'lifecycle_lease_held',
    ownerSession: change.ownerSession,
    leaseUntil: change.leaseUntil,
  })

  const renewal = await app(true).app.request(`/v1/lifecycle/changes/${changeId}/lease/renew`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ session: 'other-session', epoch: 0, ttlSeconds: 30 }),
  })
  expect((await renewal.json()) as object).toMatchObject({ code: 'lifecycle_write_fenced' })
})

test('lifecycle routes keep reads bounded and tenant scoped', async () => {
  const fixture = app()
  expect(fixture.app.routes.map(({ method, path }) => `${method} ${path}`)).toEqual(
    expect.arrayContaining([...contractRoutes]),
  )
  const list = await fixture.app.request(`/v1/lifecycle/changes?projectId=${projectId}&limit=1`)
  expect(list.status).toBe(200)
  expect(fixture.listedSpace()).toBe('space-a')
  expect((await list.json()) as object).toMatchObject({ items: [change] })
  expect((await fixture.app.request(`/v1/lifecycle/changes/${changeId}`)).status).toBe(200)
  expect(
    (await fixture.app.request(`/v1/lifecycle/changes/${changeId}/attempts?limit=1`)).status,
  ).toBe(200)
})

test('lifecycle change filtering and stage-failure windows are validated at the route edge', async () => {
  const fixture = app()
  const list = await fixture.app.request(
    `/v1/lifecycle/changes?projectId=${projectId}&limit=1&failedAfterLand=true&open=true`,
  )
  expect(list.status).toBe(200)
  expect(fixture.failedAfterLand()).toBe(true)
  expect(fixture.openOnly()).toBe(true)
  expect(
    (await fixture.app.request(`/v1/lifecycle/stage-failures?projectId=${projectId}`)).status,
  ).toBe(400)
  const invalidProject = await fixture.app.request(
    `/v1/lifecycle/stage-failures?projectId=not-a-uuid&since=${encodeURIComponent(new Date().toISOString())}`,
  )
  expect(invalidProject.status).toBe(400)
  expect(await invalidProject.json()).toEqual({
    error: 'projectId is required and must be a UUID',
  })
  expect(
    (
      await fixture.app.request(
        `/v1/lifecycle/stage-failures?projectId=${projectId}&since=2020-01-01T00:00:00.000Z`,
      )
    ).status,
  ).toBe(400)
  const since = new Date(Date.now() - 60_000).toISOString()
  const counted = await fixture.app.request(
    `/v1/lifecycle/stage-failures?projectId=${projectId}&since=${encodeURIComponent(since)}`,
  )
  expect(counted.status).toBe(200)
  expect(await counted.json()).toEqual([{ stage: 'release', failed: 2 }])
  const boundary = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000 - 4 * 60 * 1000).toISOString()
  expect(
    (
      await fixture.app.request(
        `/v1/lifecycle/stage-failures?projectId=${projectId}&since=${encodeURIComponent(boundary)}`,
      )
    ).status,
  ).toBe(200)
})

test('lifecycle writes expose every route and classify take separately from fenced writes', async () => {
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
    expect((await response.json()) as object).toMatchObject(
      suffix === '/lease'
        ? { code: 'lifecycle_lease_held', ownerSession: change.ownerSession }
        : { remedy: `${PLATFORM_SLUG} change show DEV-2906` },
    )
  }
})

test('lifecycle attempt writes validate a step against its stage closed set', async () => {
  const request = (stage: string, step: string | null) =>
    app().app.request(`/v1/lifecycle/changes/${changeId}/attempts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        session: 'session',
        epoch: 1,
        stage,
        step,
        attempt: 1,
        status: 'done',
      }),
    })

  expect((await request('plan', 'lenses')).status).toBe(422)
  expect((await request('review', 'lenses')).status).toBe(409)
  expect((await request('plan', null)).status).toBe(409)
})

test('an unseen lifecycle resource observation returns a coded not-found refusal', async () => {
  const fixture = app(false, undefined, { kind: 'not-found' })
  const response = await fixture.app.request(
    `/v1/lifecycle/resources/${crypto.randomUUID()}/observation`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        session: 'session',
        epoch: 1,
        machine: 'machine',
        observed: 'present',
      }),
    },
  )
  expect(response.status).toBe(404)
  expect(await response.json()).toEqual({
    error: 'lifecycle resource is not visible in this space',
    code: 'lifecycle_resource_not_found',
    remedy: `resource is not visible in this space; re-read the owning change with ${PLATFORM_NAME} change show <task>`,
  })
})

test('lifecycle mutation routes map database failures through writeError', async () => {
  const routes = [
    ['/lease', { session: 'session', machine: 'machine', ttlSeconds: 30 }, 'takeLifecycleLease'],
    ['/lease/renew', { session: 'session', epoch: 1, ttlSeconds: 30 }, 'renewLifecycleLease'],
    ['/lease/release', { session: 'session', epoch: 1 }, 'releaseLifecycleLease'],
    [
      '/attempts',
      { session: 'session', epoch: 1, stage: 'open', attempt: 1, status: 'running' },
      'writeLifecycleAttempt',
    ],
  ] as const
  for (const [suffix, body, method] of routes) {
    const throwing = app(false, method)
    const response = await throwing.app.request(`/v1/lifecycle/changes/${changeId}${suffix}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    expect(response.status, method).toBe(503)
    expect(await response.json()).toEqual({ mapped: 'database unavailable' })
  }
})

test('close only accepts the two close outcomes and names resources still owned', async () => {
  const fixture = app()
  const close = (outcome: string) =>
    fixture.app.request(`/v1/lifecycle/changes/${changeId}/close`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ session: 'session', epoch: 1, outcome }),
    })
  expect((await close('landed-stage-failed')).status).toBe(422)
  expect(await (await close('done')).json()).toEqual({ kind: 'ok' })
  const kept = await close('abandoned')
  expect(kept.status).toBe(409)
  expect(await kept.json()).toMatchObject({
    kind: 'resources-left',
    error: 'lifecycle change still owns tree /trees/work',
    remedy: `${PLATFORM_SLUG} change reconcile ${change.taskKey}`,
  })
})

test('flow routes expose an explore record, the conflicting flow number, and a fenced selection', async () => {
  const server = app().app
  const post = (url: string, body: unknown) =>
    server.request(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  const opened = await post('/v1/lifecycle/flows', {
    projectId: change.projectId,
    session: 's',
    machine: 'm',
  })
  expect(opened.status).toBe(201)
  expect(await opened.json()).toMatchObject({ taskKey: null, number: 12, currentStage: 'explore' })
  const fence = { session: 's', epoch: 1 }
  const assigned = await post(`/v1/lifecycle/flows/${change.id}/task`, {
    ...fence,
    taskKey: 'DEV-1',
    kind: 'fix',
  })
  expect(assigned.status).toBe(409)
  const conflict = {
    code: 'lifecycle_task_has_flow',
    number: 12,
    remedy: `${PLATFORM_SLUG} change show DEV-1`,
  }
  expect(await assigned.json()).toMatchObject(conflict)
  const legacyOpen = await post('/v1/lifecycle/changes', {
    projectId,
    taskKey: 'DEV-1',
    mode: 'default',
  })
  expect(legacyOpen.status).toBe(409)
  expect(await legacyOpen.json()).toMatchObject(conflict)
  const current = await post(`/v1/lifecycle/flows/${change.id}/current`, fence)
  expect(current.status).toBe(409)
  expect(await current.json()).toMatchObject({ code: 'lifecycle_conflict' })
})

test('workflow move routes enforce their page and body contracts', async () => {
  const { app: server } = app()
  const base = `/v1/lifecycle/changes/${changeId}`
  for (const path of ['obligations', 'step-texts']) {
    const valid = await server.request(`${base}/${path}?limit=1&after=${changeId}`)
    expect(await valid.json()).toEqual({ items: [], nextCursor: null })
    expect((await server.request(`${base}/${path}?limit=101`)).status).toBe(400)
    expect((await server.request(`${base}/${path}?limit=1&after=invalid`)).status).toBe(400)
  }
  const move = (body: object) =>
    server.request(`${base}/moves`, { method: 'POST', body: JSON.stringify(body) })
  const holder = { session: 'owner', epoch: 1 }
  expect(
    (
      await move({
        ...holder,
        open: { stage: 'explore', step: 'an-original-step', idempotencyKey: 'key' },
      })
    ).status,
  ).toBe(200)
  expect(
    (
      await move({
        ...holder,
        wait: { attemptId: changeId, name: 'approval', payload: null },
        close: {
          attemptId: changeId,
          status: 'done',
          outputs: [],
          endedAt: change.createdAt,
        },
      })
    ).status,
  ).toBe(422)

  const round = {
    ...holder,
    round: { id: changeId },
    expect: { attemptId: changeId, updatedAt: change.createdAt },
    close: { attemptId: changeId, status: 'failed', outputs: [], endedAt: change.createdAt },
    open: { stage: 'implement', step: 'implement', idempotencyKey: 'round' },
  }
  expect((await move(round)).status).toBe(200)
  for (const extra of [
    { open: undefined },
    { texts: { remove: [changeId] } },
    { copies: [] },
    { obligations: { satisfy: [] } },
  ])
    expect((await move({ ...round, ...extra })).status).toBe(422)
})

test('flow list validates its cap, cursor and task-key list', async () => {
  const fixture = app()
  const path = '/v1/lifecycle/flows'
  const listed = await fixture.app.request(
    `${path}?limit=1&taskKeys=DEV-1&taskKeys=DEV-2&keyless=false`,
  )
  expect(await listed.json()).toEqual({ items: [], nextCursor: null })
  for (const query of ['limit=0', 'limit=101', 'limit=1&after=invalid', 'limit=1&taskKeys=']) {
    expect((await fixture.app.request(`${path}?${query}`)).status).toBe(400)
  }
})
