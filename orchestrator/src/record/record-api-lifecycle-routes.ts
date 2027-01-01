// concern: record-api-lifecycle-routes
/** Validates the bounded hosted lifecycle HTTP surface. */

import type { Context, Hono } from 'hono'
import type {
  LifecycleAttemptRecord,
  LifecycleAttemptWrite,
  LifecycleChangeOpenResult,
  LifecycleChangeRecord,
  LifecycleClaimClear,
  LifecycleClaimRecord,
  LifecycleClaimTake,
  LifecycleClaimWriteResult,
  LifecycleCloseResult,
  LifecycleCloseWrite,
  LifecycleFlowAssign,
  LifecycleFlowFence,
  LifecycleFlowList,
  LifecycleFlowMove,
  LifecycleFlowOpen,
  LifecycleFlowPosition,
  LifecycleFlowResult,
  LifecycleObligation,
  LifecycleResourceIntentWrite,
  LifecycleResourceObservationWrite,
  LifecycleResourceRecord,
  LifecycleResourceWriteResult,
  LifecycleStageFailureCount,
  LifecycleStepText,
  LifecycleTenant,
  ListedLifecycleFlow,
} from '../../../shared/lifecycle-contract.ts'
import type { RecordIdentity } from './record-auth.ts'
import { pageRecordItems } from './record-cursor.ts'
import {
  LifecycleAttemptTaskRequiredError,
  LifecycleIdempotencyKeyUsedError,
} from './record-lifecycle.ts'
import {
  type LifecycleConversion,
  type LifecycleConversionResult,
  lifecycleConversionInput,
} from './record-lifecycle-conversion-input.ts'
import { lifecycleInput as input, missingChildResourceName } from './record-lifecycle-input.ts'
import type { LifecycleMovePage } from './record-lifecycle-move-read.ts'
import {
  lifecycleInvalid as invalid,
  lifecycleRefusal as refusal,
} from './record-lifecycle-refusal.ts'

type Environment = { Variables: { identity: RecordIdentity; destinationSpaceId?: string } }
type Tenant = Omit<LifecycleTenant, 'spaceIds'> & { spaceIds: string[] }
type Helpers = {
  scope(context: Context<Environment>): Tenant | null
  noSpace(context: Context<Environment>): Response
  writeError(context: Context<Environment>, error: unknown): Response
}

export type RecordLifecycleRouteDeps = {
  convertLifecyclePlan(input: Tenant & LifecycleConversion): Promise<LifecycleConversionResult>
  moveLifecycleFlow(
    input: Tenant & LifecycleFlowMove & { id: string },
  ): Promise<LifecycleFlowPosition>
  listLifecycleObligations(input: Tenant & LifecycleMovePage): Promise<LifecycleObligation[]>
  listLifecycleStepTexts(input: Tenant & LifecycleMovePage): Promise<LifecycleStepText[]>
  openLifecycleFlow(input: Tenant & LifecycleFlowOpen): Promise<LifecycleChangeRecord>
  assignLifecycleFlow(input: Tenant & LifecycleFlowAssign): Promise<LifecycleFlowResult>
  makeLifecycleFlowCurrent(
    input: Tenant & LifecycleFlowFence,
  ): Promise<Exclude<LifecycleFlowResult, { kind: 'task-has-flow' }>>
  openLifecycleChange(
    input: Tenant & { projectId: string; taskKey: string; mode: string },
  ): Promise<LifecycleChangeOpenResult>
  listLifecycleFlows(
    input: Tenant & LifecycleFlowList & { limit: number },
  ): Promise<ListedLifecycleFlow[]>
  listLifecycleChanges(
    input: Tenant & {
      projectId: string
      number?: number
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
  getLifecycleChange(
    input: Tenant & { id: string },
  ): Promise<LifecycleFlowPosition['change'] | null>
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

const conflict = (context: Context<Environment>, change: LifecycleChangeRecord | null) =>
  context.json(...refusal.fenced(change))

const leaseHeld = (context: Context<Environment>, change: LifecycleChangeRecord | null) =>
  context.json(...refusal.leaseHeld(change))

function registerLifecycleReadRoutes(
  app: Hono<Environment>,
  deps: RecordLifecycleRouteDeps,
  helpers: Helpers,
): void {
  app.get('/v1/lifecycle/changes', async (context) => {
    const tenant = helpers.scope(context)
    if (!tenant) return helpers.noSpace(context)
    const query = input.changes.safeParse(context.req.query())
    if (!query.success) return context.json(...invalid.changes)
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
  registerLifecycleFlowListRoute(app, deps, helpers)
  registerLifecycleStageFailureRoute(app, deps, helpers)
  app.get('/v1/lifecycle/changes/:id', async (context) => {
    const tenant = helpers.scope(context)
    if (!tenant) return helpers.noSpace(context)
    const parsed = input.id.safeParse(context.req.param('id'))
    if (!parsed.success) return context.json(...invalid.id)
    const item = await deps.getLifecycleChange({ ...tenant, id: parsed.data })
    return item ? context.json(item) : context.json(...refusal.notFound)
  })
  app.get('/v1/lifecycle/changes/:id/attempts', async (context) => {
    const tenant = helpers.scope(context)
    if (!tenant) return helpers.noSpace(context)
    const changeId = input.id.safeParse(context.req.param('id'))
    const query = input.attempts.safeParse(context.req.query())
    if (!changeId.success || !query.success) return context.json(...invalid.attempts)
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
    const changeId = input.id.safeParse(context.req.param('id'))
    const query = input.resources.safeParse(context.req.query())
    if (!changeId.success || !query.success) return context.json(...invalid.resources)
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

function registerLifecycleFlowListRoute(
  app: Hono<Environment>,
  deps: RecordLifecycleRouteDeps,
  helpers: Helpers,
) {
  app.get('/v1/lifecycle/flows', async (context) => {
    const tenant = helpers.scope(context)
    if (!tenant) return helpers.noSpace(context)
    const query = input.flows.safeParse({
      ...context.req.query(),
      taskKeys: context.req.queries('taskKeys'),
    })
    if (!query.success) return context.json(...invalid.flows)
    const items = await deps.listLifecycleFlows({ ...tenant, ...query.data })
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
    const projectId = input.id.safeParse(context.req.query('projectId'))
    if (!projectId.success) return context.json(...invalid.projectId)
    const since = input.since.safeParse(context.req.query('since'))
    if (!since.success) return context.json(...invalid.since)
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
    const resourceId = input.id.safeParse(context.req.param('id'))
    const query = input.claims.safeParse(context.req.query())
    if (!resourceId.success || !query.success) return context.json(...invalid.claims)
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
    const changeId = input.id.safeParse(context.req.param('id'))
    const body = input.lease.safeParse(await context.req.json().catch(() => null))
    if (!changeId.success || !body.success) return context.json(...invalid.lease)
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
    const changeId = input.id.safeParse(context.req.param('id'))
    const body = input.renew.safeParse(await context.req.json().catch(() => null))
    if (!changeId.success || !body.success) return context.json(...invalid.lease)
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
    const changeId = input.id.safeParse(context.req.param('id'))
    const body = input.fence.safeParse(await context.req.json().catch(() => null))
    if (!changeId.success || !body.success) return context.json(...invalid.lease)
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
    const changeId = input.id.safeParse(context.req.param('id'))
    const body = input.attempt.safeParse(await context.req.json().catch(() => null))
    if (!changeId.success || !body.success) return context.json(...invalid.attempt)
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
      if (error instanceof LifecycleIdempotencyKeyUsedError)
        return context.json(...refusal.idempotencyKeyUsed(changeId.data, error.holder))
      if (error instanceof LifecycleAttemptTaskRequiredError)
        return context.json(...refusal.taskRequired(changeId.data))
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
    const changeId = input.id.safeParse(context.req.param('id'))
    const body = input.resourceIntent.safeParse(await context.req.json().catch(() => null))
    if (!body.success && missingChildResourceName(body.error))
      return context.json(...invalid.childName)
    if (!changeId.success || !body.success) return context.json(...invalid.resourceIntent)
    try {
      const result = await deps.writeLifecycleResourceIntent({
        ...tenant,
        changeId: changeId.data,
        ...body.data,
      })
      if (result.kind === 'ok') return context.json(result.resource)
      if (result.kind === 'parent-missing')
        return context.json(...refusal.resource(result.kind, changeId.data))
      const change = await deps.getLifecycleChange({ ...tenant, id: changeId.data })
      return context.json(...refusal.resource(result.kind, change?.taskKey ?? change?.id))
    } catch (error) {
      return helpers.writeError(context, error)
    }
  })
  app.post('/v1/lifecycle/resources/:id/observation', async (context) => {
    const tenant = helpers.scope(context)
    if (!tenant) return helpers.noSpace(context)
    const resourceId = input.id.safeParse(context.req.param('id'))
    const body = input.resourceObservation.safeParse(await context.req.json().catch(() => null))
    if (!resourceId.success || !body.success) return context.json(...invalid.resourceObservation)
    try {
      const result = await deps.writeLifecycleResourceObservation({
        ...tenant,
        id: resourceId.data,
        ...body.data,
      })
      return result.kind === 'ok'
        ? context.json(result.resource)
        : context.json(...refusal.resource(result.kind))
    } catch (error) {
      return helpers.writeError(context, error)
    }
  })
  app.post('/v1/lifecycle/resources/:id/claims', async (context) => {
    const tenant = helpers.scope(context)
    if (!tenant) return helpers.noSpace(context)
    const resourceId = input.id.safeParse(context.req.param('id'))
    const body = input.claimTake.safeParse(await context.req.json().catch(() => null))
    if (!resourceId.success || !body.success) return context.json(...invalid.claimTake)
    try {
      const result = await deps.takeLifecycleClaim({
        ...tenant,
        resourceId: resourceId.data,
        holderKind: body.data.holder_kind,
        holderId: body.data.holder_id,
        machine: body.data.machine,
        liveUntil: body.data.live_until,
      })
      return result.kind === 'ok'
        ? context.json(result.claim)
        : context.json(...refusal.claim(result))
    } catch (error) {
      return helpers.writeError(context, error)
    }
  })
  app.post('/v1/lifecycle/claims/:id/clear', async (context) => {
    const tenant = helpers.scope(context)
    if (!tenant) return helpers.noSpace(context)
    const claimId = input.id.safeParse(context.req.param('id'))
    const body = input.claimClear.safeParse(await context.req.json().catch(() => null))
    if (!claimId.success || !body.success) return context.json(...invalid.claimClear)
    try {
      const result = await deps.clearLifecycleClaim({
        ...tenant,
        id: claimId.data,
        machine: body.data.machine,
      })
      return result.kind === 'ok'
        ? context.json(result.claim)
        : context.json(...refusal.claim(result))
    } catch (error) {
      return helpers.writeError(context, error)
    }
  })
}

function taskHasFlow(context: Context<Environment>, taskKey: string, number: number) {
  return context.json(...refusal.taskHasFlow(taskKey, number))
}

function flowWriteResult(
  context: Context<Environment>,
  result: Exclude<LifecycleFlowResult, { kind: 'task-has-flow' }>,
  changeId: string,
) {
  if (result.kind === 'ok') return context.json(result.change)
  return context.json(...refusal.flowConflict(changeId))
}

function registerLifecycleFlowRoutes(
  app: Hono<Environment>,
  deps: RecordLifecycleRouteDeps,
  helpers: Helpers,
) {
  app.post('/v1/lifecycle/flows', async (context) => {
    const scope = helpers.scope(context)
    if (!scope) return helpers.noSpace(context)
    const body = input.openFlow.safeParse(await context.req.json().catch(() => null))
    if (!body.success) return context.json(...invalid.openFlow)
    try {
      return context.json(await deps.openLifecycleFlow({ ...scope, ...body.data }), 201)
    } catch (error) {
      return helpers.writeError(context, error)
    }
  })
  app.post('/v1/lifecycle/flows/:id/task', async (context) => {
    const scope = helpers.scope(context)
    if (!scope) return helpers.noSpace(context)
    const changeId = input.id.safeParse(context.req.param('id'))
    const body = input.assignment.safeParse(await context.req.json().catch(() => null))
    if (!changeId.success || !body.success) return context.json(...invalid.assignment)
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
    const changeId = input.id.safeParse(context.req.param('id'))
    const body = input.fence.safeParse(await context.req.json().catch(() => null))
    if (!changeId.success || !body.success) return context.json(...invalid.current)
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
    const body = input.openChange.safeParse(await context.req.json().catch(() => null))
    if (!body.success) return context.json(...invalid.openChange)
    try {
      const result = await deps.openLifecycleChange({ ...tenant, ...body.data })
      return result.kind === 'task-has-flow'
        ? taskHasFlow(context, body.data.taskKey, result.number)
        : context.json(result.change, 201)
    } catch (error) {
      return helpers.writeError(context, error)
    }
  })
  registerLifecycleConversionRoute(app, deps, helpers)
  registerLifecycleFlowRoutes(app, deps, helpers)
  registerLifecycleMoveRoutes(app, deps, helpers)
  registerLifecycleReadRoutes(app, deps, helpers)
  registerLifecycleClaimReadRoute(app, deps, helpers)
  registerLifecycleMutationRoutes(app, deps, helpers)
  registerLifecycleCloseRoute(app, deps, helpers)
  registerLifecycleResourceMutationRoutes(app, deps, helpers)
}

function registerLifecycleConversionRoute(
  app: Hono<Environment>,
  deps: RecordLifecycleRouteDeps,
  helpers: Helpers,
) {
  app.post('/v1/lifecycle/plans/convert', async (context) => {
    const tenant = helpers.scope(context)
    if (!tenant) return helpers.noSpace(context)
    const body = lifecycleConversionInput.safeParse(await context.req.json().catch(() => null))
    if (!body.success) return context.json(...invalid.move)
    try {
      return context.json(await deps.convertLifecyclePlan({ ...tenant, ...body.data }))
    } catch (error) {
      return helpers.writeError(context, error)
    }
  })
}

function registerLifecycleCloseRoute(
  app: Hono<Environment>,
  deps: RecordLifecycleRouteDeps,
  helpers: Helpers,
): void {
  app.post('/v1/lifecycle/changes/:id/close', async (context) => {
    const tenant = helpers.scope(context)
    if (!tenant) return helpers.noSpace(context)
    const changeId = input.id.safeParse(context.req.param('id'))
    const body = input.close.safeParse(await context.req.json().catch(() => null))
    if (!changeId.success || !body.success) return context.json(...invalid.close)
    try {
      const result = await deps.closeLifecycleChange({ ...tenant, id: changeId.data, ...body.data })
      if (result.kind === 'ok') return context.json(result)
      const [response, status] = refusal.close(result)
      return context.json(response, status)
    } catch (error) {
      return helpers.writeError(context, error)
    }
  })
}

function registerLifecycleMoveRoutes(
  app: Hono<Environment>,
  deps: RecordLifecycleRouteDeps,
  helpers: Helpers,
) {
  app.post('/v1/lifecycle/changes/:id/moves', async (context) => {
    const tenant = helpers.scope(context)
    if (!tenant) return helpers.noSpace(context)
    const id = input.id.safeParse(context.req.param('id'))
    const body = input.move.safeParse(await context.req.json().catch(() => null))
    if (!id.success || !body.success) return context.json(...invalid.move)
    try {
      return context.json(await deps.moveLifecycleFlow({ ...tenant, id: id.data, ...body.data }))
    } catch (error) {
      return helpers.writeError(context, error)
    }
  })
  app.get('/v1/lifecycle/changes/:id/obligations', (context) =>
    readMovePage(context, helpers, 'obligations', deps.listLifecycleObligations),
  )
  app.get('/v1/lifecycle/changes/:id/step-texts', (context) =>
    readMovePage(context, helpers, 'stepTexts', deps.listLifecycleStepTexts),
  )
}

async function readMovePage<T extends { id: string }>(
  context: Context<Environment>,
  helpers: Helpers,
  kind: 'obligations' | 'stepTexts',
  read: (input: Tenant & LifecycleMovePage) => Promise<T[]>,
) {
  const tenant = helpers.scope(context)
  if (!tenant) return helpers.noSpace(context)
  const changeId = input.id.safeParse(context.req.param('id'))
  const query = input[kind].safeParse(context.req.query())
  if (!changeId.success || !query.success) return context.json(...invalid[kind])
  const items = await read({ ...tenant, ...query.data, changeId: changeId.data })
  return context.json(
    pageRecordItems(
      items,
      query.data.limit,
      (row) => row.id,
      false,
      (row) => row,
    ),
  )
}
