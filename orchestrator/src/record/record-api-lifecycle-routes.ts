// concern: record-api-lifecycle-routes
/** Validates the bounded hosted lifecycle HTTP surface. */

import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { LIFECYCLE_STAGE_STATUSES, LIFECYCLE_STAGES } from '../../../shared/lifecycle-stages.ts'
import {
  LIFECYCLE_ATTEMPTS_PAGE_LIMIT,
  LIFECYCLE_CHANGES_PAGE_LIMIT,
} from '../../../shared/record-paging-contract.ts'
import type { RecordIdentity } from './record-auth.ts'
import { pageRecordItems } from './record-cursor.ts'
import type {
  LifecycleAttemptRecord,
  LifecycleAttemptWrite,
  LifecycleChangeRecord,
  LifecycleTenant,
} from './record-lifecycle.ts'
import { LIFECYCLE_LEASE_MAX_SECONDS } from './record-lifecycle.ts'

type Environment = { Variables: { identity: RecordIdentity; destinationSpaceId?: string } }
type Tenant = Omit<LifecycleTenant, 'spaceIds'> & { spaceIds: string[] }
type Helpers = {
  scope(context: Context<Environment>): Tenant | null
  noSpace(context: Context<Environment>): Response
  writeError(context: Context<Environment>, error: unknown): Response
}

export type RecordLifecycleRouteDeps = {
  openLifecycleChange(
    input: Tenant & { projectId: string; taskKey: string; mode: string },
  ): Promise<LifecycleChangeRecord>
  listLifecycleChanges(
    input: Tenant & {
      projectId: string
      taskKey?: string | null
      after?: string | null
      limit: number
    },
  ): Promise<LifecycleChangeRecord[]>
  getLifecycleChange(input: Tenant & { id: string }): Promise<LifecycleChangeRecord | null>
  listLifecycleAttempts(
    input: Tenant & { changeId: string; after?: string | null; limit: number },
  ): Promise<LifecycleAttemptRecord[]>
  takeLifecycleLease(
    input: Tenant & {
      id: string
      session: string
      machine: string
      ttlSeconds: number
    },
  ): Promise<Pick<LifecycleChangeRecord, 'epoch' | 'leaseUntil'> | null>
  renewLifecycleLease(
    input: Tenant & { id: string; session: string; epoch: number; ttlSeconds: number },
  ): Promise<string | null>
  releaseLifecycleLease(
    input: Tenant & { id: string; session: string; epoch: number },
  ): Promise<boolean>
  writeLifecycleAttempt(
    input: Tenant & LifecycleAttemptWrite,
  ): Promise<LifecycleAttemptRecord | null>
}

const id = z.string().uuid()
const page = (cap: number) =>
  z.object({
    limit: z.coerce.number().int().min(1).max(cap),
    after: id.optional(),
  })
const lease = z.object({
  session: z.string().min(1),
  machine: z.string().min(1),
  ttlSeconds: z.number().int().min(1).max(LIFECYCLE_LEASE_MAX_SECONDS),
})
const attempt = z.object({
  session: z.string().min(1),
  epoch: z.number().int().nonnegative(),
  stage: z.enum(LIFECYCLE_STAGES),
  attempt: z.number().int().min(1),
  status: z.enum(LIFECYCLE_STAGE_STATUSES),
  outputs: z.unknown().optional(),
  error: z.string().nullable().optional(),
  remedy: z.string().nullable().optional(),
  idempotencyKey: z.string().nullable().optional(),
  waitName: z.string().nullable().optional(),
  waitPayload: z.unknown().optional(),
  startedAt: z.iso.datetime().nullable().optional(),
  endedAt: z.iso.datetime().nullable().optional(),
})

const conflict = (context: Context<Environment>, change: LifecycleChangeRecord | null) =>
  context.json(
    {
      error: 'lifecycle write lost its lease or requested a disallowed transition',
      remedy: `${PLATFORM_SLUG} change show ${change?.taskKey ?? '<task-key>'}`,
    },
    409,
  )

function registerLifecycleReadRoutes(
  app: Hono<Environment>,
  deps: RecordLifecycleRouteDeps,
  helpers: Helpers,
): void {
  app.get('/v1/lifecycle/changes', async (context) => {
    const tenant = helpers.scope(context)
    if (!tenant) return helpers.noSpace(context)
    const query = page(LIFECYCLE_CHANGES_PAGE_LIMIT)
      .extend({ projectId: id, taskKey: z.string().min(1).optional() })
      .safeParse(context.req.query())
    if (!query.success) return context.json({ error: 'invalid lifecycle change list query' }, 400)
    const items = await deps.listLifecycleChanges({
      ...tenant,
      ...query.data,
      after: query.data.after ?? null,
    })
    return context.json(
      pageRecordItems(
        items,
        query.data.limit,
        (item) => item.id,
        false,
        (value) => value,
      ),
    )
  })
  app.get('/v1/lifecycle/changes/:id', async (context) => {
    const tenant = helpers.scope(context)
    if (!tenant) return helpers.noSpace(context)
    const parsed = id.safeParse(context.req.param('id'))
    if (!parsed.success) return context.json({ error: 'invalid lifecycle change id' }, 400)
    const item = await deps.getLifecycleChange({ ...tenant, id: parsed.data })
    return item ? context.json(item) : context.json({ error: 'lifecycle change not found' }, 404)
  })
  app.get('/v1/lifecycle/changes/:id/attempts', async (context) => {
    const tenant = helpers.scope(context)
    if (!tenant) return helpers.noSpace(context)
    const changeId = id.safeParse(context.req.param('id'))
    const query = page(LIFECYCLE_ATTEMPTS_PAGE_LIMIT).safeParse(context.req.query())
    if (!changeId.success || !query.success)
      return context.json({ error: 'invalid lifecycle attempt list query' }, 400)
    const items = await deps.listLifecycleAttempts({
      ...tenant,
      changeId: changeId.data,
      ...query.data,
      after: query.data.after ?? null,
    })
    return context.json(
      pageRecordItems(
        items,
        query.data.limit,
        (item) => item.id,
        false,
        (value) => value,
      ),
    )
  })
}

function registerLifecycleMutationRoutes(
  app: Hono<Environment>,
  deps: RecordLifecycleRouteDeps,
  helpers: Helpers,
): void {
  app.post('/v1/lifecycle/changes/:id/lease', async (context) => {
    const tenant = helpers.scope(context)
    if (!tenant) return helpers.noSpace(context)
    const changeId = id.safeParse(context.req.param('id'))
    const body = lease.safeParse(await context.req.json().catch(() => null))
    if (!changeId.success || !body.success)
      return context.json({ error: 'invalid lease body' }, 422)
    try {
      const result = await deps.takeLifecycleLease({ ...tenant, id: changeId.data, ...body.data })
      if (!result)
        return conflict(context, await deps.getLifecycleChange({ ...tenant, id: changeId.data }))
      return context.json(result)
    } catch (error) {
      return helpers.writeError(context, error)
    }
  })
  app.post('/v1/lifecycle/changes/:id/lease/renew', async (context) => {
    const tenant = helpers.scope(context)
    if (!tenant) return helpers.noSpace(context)
    const changeId = id.safeParse(context.req.param('id'))
    const body = lease
      .omit({ machine: true })
      .extend({ epoch: z.number().int().nonnegative() })
      .safeParse(await context.req.json().catch(() => null))
    if (!changeId.success || !body.success)
      return context.json({ error: 'invalid lease body' }, 422)
    try {
      const leaseUntil = await deps.renewLifecycleLease({
        ...tenant,
        id: changeId.data,
        ...body.data,
      })
      if (!leaseUntil)
        return conflict(context, await deps.getLifecycleChange({ ...tenant, id: changeId.data }))
      return context.json({ leaseUntil })
    } catch (error) {
      return helpers.writeError(context, error)
    }
  })
  app.post('/v1/lifecycle/changes/:id/lease/release', async (context) => {
    const tenant = helpers.scope(context)
    if (!tenant) return helpers.noSpace(context)
    const changeId = id.safeParse(context.req.param('id'))
    const body = z
      .object({ session: z.string().min(1), epoch: z.number().int().nonnegative() })
      .safeParse(await context.req.json().catch(() => null))
    if (!changeId.success || !body.success)
      return context.json({ error: 'invalid lease body' }, 422)
    try {
      const released = await deps.releaseLifecycleLease({
        ...tenant,
        id: changeId.data,
        ...body.data,
      })
      if (!released)
        return conflict(context, await deps.getLifecycleChange({ ...tenant, id: changeId.data }))
      return context.json({ released: true })
    } catch (error) {
      return helpers.writeError(context, error)
    }
  })
  app.post('/v1/lifecycle/changes/:id/attempts', async (context) => {
    const tenant = helpers.scope(context)
    if (!tenant) return helpers.noSpace(context)
    const changeId = id.safeParse(context.req.param('id'))
    const body = attempt.safeParse(await context.req.json().catch(() => null))
    if (!changeId.success || !body.success)
      return context.json({ error: 'invalid lifecycle attempt body' }, 422)
    try {
      const result = await deps.writeLifecycleAttempt({
        ...tenant,
        changeId: changeId.data,
        ...body.data,
      })
      if (!result)
        return conflict(context, await deps.getLifecycleChange({ ...tenant, id: changeId.data }))
      return context.json(result)
    } catch (error) {
      return helpers.writeError(context, error)
    }
  })
}

export function registerRecordLifecycleRoutes(
  app: Hono<Environment>,
  deps: RecordLifecycleRouteDeps,
  helpers: Helpers,
): void {
  app.post('/v1/lifecycle/changes', async (context) => {
    const tenant = helpers.scope(context)
    if (!tenant) return helpers.noSpace(context)
    const body = z
      .object({ projectId: id, taskKey: z.string().min(1), mode: z.string().min(1) })
      .safeParse(await context.req.json().catch(() => null))
    if (!body.success) return context.json({ error: 'invalid lifecycle change body' }, 422)
    try {
      return context.json(await deps.openLifecycleChange({ ...tenant, ...body.data }), 201)
    } catch (error) {
      return helpers.writeError(context, error)
    }
  })
  registerLifecycleReadRoutes(app, deps, helpers)
  registerLifecycleMutationRoutes(app, deps, helpers)
}
