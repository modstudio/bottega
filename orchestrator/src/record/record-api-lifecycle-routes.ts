// concern: record-api-lifecycle-routes
/** Validates the bounded hosted lifecycle HTTP surface. */

import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { PLATFORM_NAME, PLATFORM_SLUG } from '../../../shared/brand.ts'
import type {
  LifecycleAttemptRecord,
  LifecycleAttemptWrite,
  LifecycleChangeOpenResult,
  LifecycleChangeRecord,
  LifecycleClaimClear,
  LifecycleClaimRecord,
  LifecycleClaimTake,
  LifecycleCloseResult,
  LifecycleCloseWrite,
  LifecycleFlowAssign,
  LifecycleFlowFence,
  LifecycleFlowOpen,
  LifecycleFlowResult,
  LifecycleResourceIntentWrite,
  LifecycleResourceObservationWrite,
  LifecycleResourceRecord,
  LifecycleStageFailureCount,
  LifecycleTenant,
} from '../../../shared/lifecycle-contract.ts'
import {
  LIFECYCLE_CLOSE_OUTCOMES,
  LIFECYCLE_FLOW_KINDS,
  LIFECYCLE_RESOURCE_DESIRES,
  LIFECYCLE_RESOURCE_KINDS,
  LIFECYCLE_RESOURCE_OBSERVATIONS,
  lifecycleStageFailureWindowAllowed,
} from '../../../shared/lifecycle-contract.ts'
import {
  LIFECYCLE_STAGE_STATUSES,
  LIFECYCLE_STAGES,
  lifecycleSubStepsFor,
} from '../../../shared/lifecycle-stages.ts'
import {
  LIFECYCLE_ATTEMPTS_PAGE_LIMIT,
  LIFECYCLE_CHANGES_PAGE_LIMIT,
  LIFECYCLE_CLAIMS_PAGE_LIMIT,
  LIFECYCLE_RESOURCES_PAGE_LIMIT,
} from '../../../shared/record-paging-contract.ts'
import type { RecordIdentity } from './record-auth.ts'
import { pageRecordItems } from './record-cursor.ts'
import type { LifecycleClaimWriteResult, LifecycleResourceWriteResult } from './record-lifecycle.ts'
import {
  LIFECYCLE_LEASE_MAX_SECONDS,
  LifecycleAttemptTaskRequiredError,
} from './record-lifecycle.ts'

type Environment = { Variables: { identity: RecordIdentity; destinationSpaceId?: string } }
type Tenant = Omit<LifecycleTenant, 'spaceIds'> & { spaceIds: string[] }
type Helpers = {
  scope(context: Context<Environment>): Tenant | null
  noSpace(context: Context<Environment>): Response
  writeError(context: Context<Environment>, error: unknown): Response
}

export type RecordLifecycleRouteDeps = {
  openLifecycleFlow(input: Tenant & LifecycleFlowOpen): Promise<LifecycleChangeRecord>
  assignLifecycleFlow(input: Tenant & LifecycleFlowAssign): Promise<LifecycleFlowResult>
  makeLifecycleFlowCurrent(
    input: Tenant & LifecycleFlowFence,
  ): Promise<Exclude<LifecycleFlowResult, { kind: 'task-has-flow' }>>
  openLifecycleChange(
    input: Tenant & { projectId: string; taskKey: string; mode: string },
  ): Promise<LifecycleChangeOpenResult>
  listLifecycleChanges(
    input: Tenant & {
      projectId: string
      taskKey?: string | null
      after?: string | null
      open?: boolean
      failedAfterLand?: boolean
      limit: number
    },
  ): Promise<LifecycleChangeRecord[]>
  listLifecycleStageFailures(
    input: Tenant & { projectId: string; since: string },
  ): Promise<LifecycleStageFailureCount[]>
  closeLifecycleChange(
    input: Tenant & LifecycleCloseWrite & { id: string },
  ): Promise<LifecycleCloseResult>
  getLifecycleChange(input: Tenant & { id: string }): Promise<LifecycleChangeRecord | null>
  listLifecycleAttempts(
    input: Tenant & { changeId: string; after?: string | null; limit: number },
  ): Promise<LifecycleAttemptRecord[]>
  listLifecycleResources(
    input: Tenant & { changeId: string; after?: string | null; limit: number },
  ): Promise<LifecycleResourceRecord[]>
  listLifecycleClaims(
    input: Tenant & { resourceId: string; after?: string | null; limit: number },
  ): Promise<LifecycleClaimRecord[]>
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
  writeLifecycleResourceIntent(
    input: Tenant & LifecycleResourceIntentWrite,
  ): Promise<LifecycleResourceWriteResult>
  writeLifecycleResourceObservation(
    input: Tenant & LifecycleResourceObservationWrite,
  ): Promise<LifecycleResourceWriteResult>
  takeLifecycleClaim(input: Tenant & LifecycleClaimTake): Promise<LifecycleClaimWriteResult>
  clearLifecycleClaim(input: Tenant & LifecycleClaimClear): Promise<LifecycleClaimWriteResult>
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
const attempt = z
  .object({
    session: z.string().min(1),
    epoch: z.number().int().nonnegative(),
    stage: z.enum(LIFECYCLE_STAGES),
    step: z.string().nullable().optional(),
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
  .superRefine((value, context) => {
    if (value.step === null || value.step === undefined) return
    const allowed = lifecycleSubStepsFor(value.stage)
    if (!allowed?.some((candidate) => candidate === value.step))
      context.addIssue({
        code: 'custom',
        path: ['step'],
        message: `step does not belong to lifecycle stage ${value.stage}`,
      })
  })
const resourceIntent = z
  .object({
    session: z.string().min(1),
    epoch: z.number().int().nonnegative(),
    machine: z.string().min(1),
    kind: z.enum(LIFECYCLE_RESOURCE_KINDS),
    parentId: id.nullable().optional(),
    name: z.string().nullable().optional(),
    path: z.string().nullable().optional(),
    branch: z.string().nullable().optional(),
    desired: z.enum(LIFECYCLE_RESOURCE_DESIRES),
    observed: z.enum(LIFECYCLE_RESOURCE_OBSERVATIONS),
    undo: z.unknown().optional(),
  })
  .superRefine((value, context) => {
    if (value.parentId && !value.name?.trim())
      context.addIssue({
        code: 'custom',
        path: ['name'],
        message: 'a child lifecycle resource requires a non-empty name',
      })
  })
const resourceObservation = z.object({
  session: z.string().min(1),
  epoch: z.number().int().nonnegative(),
  machine: z.string().min(1),
  observed: z.enum(LIFECYCLE_RESOURCE_OBSERVATIONS),
  desired: z.enum(LIFECYCLE_RESOURCE_DESIRES).optional(),
  undo: z.unknown().optional(),
})
const claimTake = z.object({
  holder_kind: z.literal('attempt'),
  holder_id: z.string().min(1),
  machine: z.string().min(1),
  live_until: z.iso.datetime().nullable().optional(),
})
const claimClear = z.object({ machine: z.string().min(1) })

const conflict = (context: Context<Environment>, change: LifecycleChangeRecord | null) =>
  context.json(
    {
      error: 'lifecycle write lost its lease or requested a disallowed transition',
      code: 'lifecycle_write_fenced',
      remedy: `${PLATFORM_SLUG} change show ${change?.taskKey ?? change?.id ?? '<task-key>'}`,
    },
    409,
  )

const leaseHeld = (context: Context<Environment>, change: LifecycleChangeRecord | null) =>
  context.json(
    {
      error: 'lifecycle lease is held by another session',
      code: 'lifecycle_lease_held',
      ownerSession: change?.ownerSession ?? null,
      leaseUntil: change?.leaseUntil ?? null,
    },
    409,
  )

const resourceConflict = (
  context: Context<Environment>,
  result: Exclude<LifecycleResourceWriteResult, { kind: 'ok' }>,
  taskKey = '<task-key>',
) => {
  if (result.kind === 'not-found')
    return context.json(
      {
        error: 'lifecycle resource is not visible in this space',
        code: 'lifecycle_resource_not_found',
        remedy: `resource is not visible in this space; re-read the owning change with ${PLATFORM_NAME} change show <task>`,
      },
      404,
    )
  if (result.kind === 'closed')
    return context.json(
      {
        error: 'lifecycle change is closed and cannot take a wanted resource',
        code: 'lifecycle_resource_closed',
        remedy: `${PLATFORM_SLUG} change show ${taskKey}`,
      },
      409,
    )
  return context.json(
    {
      error:
        result.kind === 'wrong-machine'
          ? 'lifecycle resource observation belongs to another machine'
          : result.kind === 'conflict'
            ? 'lifecycle resource identity conflicts with the recorded intent'
            : 'lifecycle resource write lost its lease',
      code: `lifecycle_resource_${result.kind.replace('-', '_')}`,
      remedy: `${PLATFORM_SLUG} change show ${taskKey}`,
    },
    409,
  )
}

const claimConflict = (
  context: Context<Environment>,
  result: Exclude<LifecycleClaimWriteResult, { kind: 'ok' }>,
) => {
  const change = result.changeId ?? '<change id>'
  const remedy =
    result.kind === 'wrong-machine'
      ? `run ${PLATFORM_SLUG} change reconcile ${change} on ${result.machine}`
      : `${PLATFORM_SLUG} change reconcile ${change}`
  return context.json(
    {
      error:
        result.kind === 'not-found'
          ? 'lifecycle claim or resource is not visible in this space'
          : 'lifecycle claim belongs to another machine',
      code: `lifecycle_claim_${result.kind.replace('-', '_')}`,
      remedy,
    },
    result.kind === 'not-found' ? 404 : 409,
  )
}

function registerLifecycleReadRoutes(
  app: Hono<Environment>,
  deps: RecordLifecycleRouteDeps,
  helpers: Helpers,
): void {
  app.get('/v1/lifecycle/changes', async (context) => {
    const tenant = helpers.scope(context)
    if (!tenant) return helpers.noSpace(context)
    const query = page(LIFECYCLE_CHANGES_PAGE_LIMIT)
      .extend({
        projectId: id,
        taskKey: z.string().min(1).optional(),
        failedAfterLand: z.stringbool().optional(),
        open: z.stringbool().optional(),
      })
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
  registerLifecycleStageFailureRoute(app, deps, helpers)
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
  app.get('/v1/lifecycle/changes/:id/resources', async (context) => {
    const tenant = helpers.scope(context)
    if (!tenant) return helpers.noSpace(context)
    const changeId = id.safeParse(context.req.param('id'))
    const query = page(LIFECYCLE_RESOURCES_PAGE_LIMIT).safeParse(context.req.query())
    if (!changeId.success || !query.success)
      return context.json({ error: 'invalid lifecycle resource list query' }, 400)
    const items = await deps.listLifecycleResources({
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

function registerLifecycleStageFailureRoute(
  app: Hono<Environment>,
  deps: RecordLifecycleRouteDeps,
  helpers: Helpers,
): void {
  app.get('/v1/lifecycle/stage-failures', async (context) => {
    const tenant = helpers.scope(context)
    if (!tenant) return helpers.noSpace(context)
    const projectId = id.safeParse(context.req.query('projectId'))
    if (!projectId.success)
      return context.json({ error: 'projectId is required and must be a UUID' }, 400)
    const since = z.iso.datetime().safeParse(context.req.query('since'))
    if (!since.success || !lifecycleStageFailureWindowAllowed(Date.parse(since.data), Date.now()))
      return context.json(
        { error: 'since is required and must be an ISO timestamp no more than 90 days ago' },
        400,
      )
    return context.json(
      await deps.listLifecycleStageFailures({
        ...tenant,
        projectId: projectId.data,
        since: since.data,
      }),
    )
  })
}

function registerLifecycleClaimReadRoute(
  app: Hono<Environment>,
  deps: RecordLifecycleRouteDeps,
  helpers: Helpers,
): void {
  app.get('/v1/lifecycle/resources/:id/claims', async (context) => {
    const tenant = helpers.scope(context)
    if (!tenant) return helpers.noSpace(context)
    const resourceId = id.safeParse(context.req.param('id'))
    const query = page(LIFECYCLE_CLAIMS_PAGE_LIMIT).safeParse(context.req.query())
    if (!resourceId.success || !query.success)
      return context.json({ error: 'invalid lifecycle claim list query' }, 400)
    const items = await deps.listLifecycleClaims({
      ...tenant,
      resourceId: resourceId.data,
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
        return leaseHeld(context, await deps.getLifecycleChange({ ...tenant, id: changeId.data }))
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
      if (error instanceof LifecycleAttemptTaskRequiredError)
        return context.json(
          {
            code: 'lifecycle_task_required',
            error: 'a task key is required after explore',
            remedy: `${PLATFORM_SLUG} change show ${changeId.data}`,
          },
          409,
        )
      return helpers.writeError(context, error)
    }
  })
}

function registerLifecycleResourceMutationRoutes(
  app: Hono<Environment>,
  deps: RecordLifecycleRouteDeps,
  helpers: Helpers,
): void {
  app.post('/v1/lifecycle/changes/:id/resources', async (context) => {
    const tenant = helpers.scope(context)
    if (!tenant) return helpers.noSpace(context)
    const changeId = id.safeParse(context.req.param('id'))
    const body = resourceIntent.safeParse(await context.req.json().catch(() => null))
    if (
      !body.success &&
      body.error.issues.some(
        (issue) => issue.path.length === 1 && issue.path[0] === 'name' && issue.code === 'custom',
      )
    )
      return context.json(
        {
          error: 'a child lifecycle resource intent requires a non-empty name',
          remedy: `supply the child name and retry ${PLATFORM_SLUG} change reconcile`,
        },
        422,
      )
    if (!changeId.success || !body.success)
      return context.json({ error: 'invalid lifecycle resource intent body' }, 422)
    try {
      const result = await deps.writeLifecycleResourceIntent({
        ...tenant,
        changeId: changeId.data,
        ...body.data,
      })
      if (result.kind === 'ok') return context.json(result.resource)
      const change = await deps.getLifecycleChange({ ...tenant, id: changeId.data })
      return resourceConflict(context, result, change?.taskKey ?? change?.id)
    } catch (error) {
      return helpers.writeError(context, error)
    }
  })
  app.post('/v1/lifecycle/resources/:id/observation', async (context) => {
    const tenant = helpers.scope(context)
    if (!tenant) return helpers.noSpace(context)
    const resourceId = id.safeParse(context.req.param('id'))
    const body = resourceObservation.safeParse(await context.req.json().catch(() => null))
    if (!resourceId.success || !body.success)
      return context.json({ error: 'invalid lifecycle resource observation body' }, 422)
    try {
      const result = await deps.writeLifecycleResourceObservation({
        ...tenant,
        id: resourceId.data,
        ...body.data,
      })
      return result.kind === 'ok'
        ? context.json(result.resource)
        : resourceConflict(context, result)
    } catch (error) {
      return helpers.writeError(context, error)
    }
  })
  app.post('/v1/lifecycle/resources/:id/claims', async (context) => {
    const tenant = helpers.scope(context)
    if (!tenant) return helpers.noSpace(context)
    const resourceId = id.safeParse(context.req.param('id'))
    const body = claimTake.safeParse(await context.req.json().catch(() => null))
    if (!resourceId.success || !body.success)
      return context.json({ error: 'invalid lifecycle claim body' }, 422)
    try {
      const result = await deps.takeLifecycleClaim({
        ...tenant,
        resourceId: resourceId.data,
        holderKind: body.data.holder_kind,
        holderId: body.data.holder_id,
        machine: body.data.machine,
        liveUntil: body.data.live_until,
      })
      return result.kind === 'ok' ? context.json(result.claim) : claimConflict(context, result)
    } catch (error) {
      return helpers.writeError(context, error)
    }
  })
  app.post('/v1/lifecycle/claims/:id/clear', async (context) => {
    const tenant = helpers.scope(context)
    if (!tenant) return helpers.noSpace(context)
    const claimId = id.safeParse(context.req.param('id'))
    const body = claimClear.safeParse(await context.req.json().catch(() => null))
    if (!claimId.success || !body.success)
      return context.json({ error: 'invalid lifecycle claim clear body' }, 422)
    try {
      const result = await deps.clearLifecycleClaim({
        ...tenant,
        id: claimId.data,
        machine: body.data.machine,
      })
      return result.kind === 'ok' ? context.json(result.claim) : claimConflict(context, result)
    } catch (error) {
      return helpers.writeError(context, error)
    }
  })
}

function taskHasFlow(context: Context<Environment>, taskKey: string, number: number) {
  return context.json(
    {
      code: 'lifecycle_task_has_flow',
      error: `the task already has open flow ${number}`,
      number,
      remedy: `${PLATFORM_SLUG} change show ${taskKey}`,
    },
    409,
  )
}

function flowWriteResult(
  context: Context<Environment>,
  result: Exclude<LifecycleFlowResult, { kind: 'task-has-flow' }>,
  changeId: string,
) {
  if (result.kind === 'ok') return context.json(result.change)
  return context.json(
    {
      code: 'lifecycle_conflict',
      error: 'the flow is not eligible for this write with the supplied lease',
      remedy: `${PLATFORM_SLUG} change show ${changeId}`,
    },
    409,
  )
}

function registerLifecycleFlowRoutes(
  app: Hono<Environment>,
  deps: RecordLifecycleRouteDeps,
  helpers: Helpers,
) {
  const session = z.string().min(1)
  const fence = z.object({ session, epoch: z.number().int().nonnegative() })
  const assignment = fence.extend({
    taskKey: z.string().min(1),
    kind: z.enum(LIFECYCLE_FLOW_KINDS),
  })
  app.post('/v1/lifecycle/flows', async (context) => {
    const scope = helpers.scope(context)
    if (!scope) return helpers.noSpace(context)
    const body = z
      .object({ projectId: id, session, machine: z.string().min(1) })
      .safeParse(await context.req.json().catch(() => null))
    if (!body.success) return context.json({ error: 'invalid lifecycle flow body' }, 422)
    try {
      return context.json(await deps.openLifecycleFlow({ ...scope, ...body.data }), 201)
    } catch (error) {
      return helpers.writeError(context, error)
    }
  })
  app.post('/v1/lifecycle/flows/:id/task', async (context) => {
    const scope = helpers.scope(context)
    if (!scope) return helpers.noSpace(context)
    const changeId = id.safeParse(context.req.param('id'))
    const body = assignment.safeParse(await context.req.json().catch(() => null))
    if (!changeId.success || !body.success)
      return context.json({ error: 'invalid lifecycle flow assignment body' }, 422)
    try {
      const result = await deps.assignLifecycleFlow({ ...scope, id: changeId.data, ...body.data })
      return result.kind === 'task-has-flow'
        ? taskHasFlow(context, body.data.taskKey, result.number)
        : flowWriteResult(context, result, changeId.data)
    } catch (error) {
      return helpers.writeError(context, error)
    }
  })
  app.post('/v1/lifecycle/flows/:id/current', async (context) => {
    const scope = helpers.scope(context)
    if (!scope) return helpers.noSpace(context)
    const changeId = id.safeParse(context.req.param('id'))
    const body = fence.safeParse(await context.req.json().catch(() => null))
    if (!changeId.success || !body.success)
      return context.json({ error: 'invalid lifecycle current flow body' }, 422)
    try {
      const result = await deps.makeLifecycleFlowCurrent({
        ...scope,
        id: changeId.data,
        ...body.data,
      })
      return flowWriteResult(context, result, changeId.data)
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
      const result = await deps.openLifecycleChange({ ...tenant, ...body.data })
      return result.kind === 'task-has-flow'
        ? taskHasFlow(context, body.data.taskKey, result.number)
        : context.json(result.change, 201)
    } catch (error) {
      return helpers.writeError(context, error)
    }
  })
  registerLifecycleFlowRoutes(app, deps, helpers)
  registerLifecycleReadRoutes(app, deps, helpers)
  registerLifecycleClaimReadRoute(app, deps, helpers)
  registerLifecycleMutationRoutes(app, deps, helpers)
  registerLifecycleCloseRoute(app, deps, helpers)
  registerLifecycleResourceMutationRoutes(app, deps, helpers)
}

const closeRefusalText = {
  fenced: 'lifecycle close lost its lease',
  'different-outcome': 'lifecycle change already closed with a different outcome',
}

function registerLifecycleCloseRoute(
  app: Hono<Environment>,
  deps: RecordLifecycleRouteDeps,
  helpers: Helpers,
): void {
  const schema = z.object({
    session: z.string().min(1),
    epoch: z.number().int().nonnegative(),
    outcome: z.enum(LIFECYCLE_CLOSE_OUTCOMES),
  })
  app.post('/v1/lifecycle/changes/:id/close', async (context) => {
    const tenant = helpers.scope(context)
    if (!tenant) return helpers.noSpace(context)
    const changeId = id.safeParse(context.req.param('id'))
    const body = schema.safeParse(await context.req.json().catch(() => null))
    if (!changeId.success || !body.success)
      return context.json({ error: 'invalid lifecycle close body' }, 422)
    try {
      const result = await deps.closeLifecycleChange({ ...tenant, id: changeId.data, ...body.data })
      if (result.kind === 'ok') return context.json(result)
      if (result.kind === 'not-found')
        return context.json(
          {
            ...result,
            error: 'lifecycle change not found',
            remedy: `${PLATFORM_SLUG} change list`,
          },
          404,
        )
      const error =
        result.kind === 'resources-left'
          ? `lifecycle change still owns ${result.resources.join(', ')}`
          : closeRefusalText[result.kind]
      const command = result.kind === 'resources-left' ? 'reconcile' : 'show'
      return context.json(
        {
          ...result,
          error,
          remedy: `${PLATFORM_SLUG} change ${command} ${result.taskKey}`,
        },
        409,
      )
    } catch (error) {
      return helpers.writeError(context, error)
    }
  })
}
