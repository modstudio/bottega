// concern: record-api-projects
/** Hosted project HTTP routes. Must not know SQL or local execution. */
import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { RECORD_PROJECTS_PAGE_LIMIT } from '../../../shared/record-paging-contract.ts'
import type { RecordProject } from '../../../shared/record-project-contract.ts'
import type { RecordIdentity } from './record-auth.ts'
import {
  decodeProjectListCursor,
  encodeProjectListCursor,
  type ProjectListCursor,
  pageRecordItems,
} from './record-cursor.ts'
import type { RecordProjectPurgeResult } from './record-project-purge-contract.ts'
import type { RecordProjectUpsertInput } from './record-projects.ts'

type ApiEnvironment = { Variables: { identity: RecordIdentity } }
type Tenant = {
  url: string
  userId: string
  spaceId: string
  spaceIds: string[]
}

const projectUpsertSchema = z.object({
  id: z.string().uuid(),
  name: z.string().trim().min(1),
  path: z.string().min(1),
  stack: z.string().nullable(),
  canon: z.boolean(),
  settings: z.record(z.string(), z.unknown()),
  retiredAt: z.string().datetime({ offset: true }).nullable(),
  expectedRevision: z.number().int().nonnegative().nullable().optional(),
})
const projectPageQuery = z.object({
  spaceId: z.string().uuid(),
  limit: z.coerce.number().int().min(1).max(RECORD_PROJECTS_PAGE_LIMIT),
  after: z.string().optional(),
})

function projectPageQueryError(context: Context<ApiEnvironment>, error: z.ZodError): string {
  const field = String(error.issues[0]?.path[0] ?? 'query')
  if (field === 'limit')
    return `project limit must be between 1 and ${RECORD_PROJECTS_PAGE_LIMIT}; send a smaller limit`
  if (field === 'spaceId' && context.req.query('spaceId') === undefined)
    return 'project spaceId is required; send the destination spaceId'
  return `project ${field} is invalid; correct ${field} and retry`
}

export function registerRecordProjectRoutes(
  app: Hono<ApiEnvironment>,
  deps: {
    readProjects(
      input: Tenant & { limit: number; after: ProjectListCursor | null },
    ): Promise<RecordProject[]>
    upsertProject(
      input: Tenant & RecordProjectUpsertInput,
    ): Promise<{ id: string; name: string; revision?: number }>
    retireProject(input: Tenant & { id: string }): Promise<{ name: string; revision: number }>
    purgeProject(
      input: Tenant & { id: string; confirmation: string },
    ): Promise<RecordProjectPurgeResult>
  },
  helpers: {
    scope(context: Context<ApiEnvironment>): Tenant | null
    noSpace(context: Context<ApiEnvironment>): Response
    writeError(context: Context<ApiEnvironment>, error: unknown): Response | Promise<Response>
  },
): void {
  app.get('/v1/projects', async (context) => {
    const tenant = helpers.scope(context)
    if (!tenant) return helpers.noSpace(context)
    const items = await deps.readProjects({
      ...tenant,
      limit: RECORD_PROJECTS_PAGE_LIMIT,
      after: null,
    })
    if (items.length > RECORD_PROJECTS_PAGE_LIMIT)
      return context.json(
        {
          error:
            'project list exceeds the legacy response; upgrade the client to use /v1/projects/page',
        },
        409,
      )
    return context.json(items)
  })
  app.get('/v1/projects/page', async (context) => {
    const tenant = helpers.scope(context)
    if (!tenant) return helpers.noSpace(context)
    const query = projectPageQuery.safeParse(context.req.query())
    if (!query.success)
      return context.json({ error: projectPageQueryError(context, query.error) }, 400)
    if (query.data.spaceId !== tenant.spaceId)
      return context.json(
        { error: 'project page spaceId must match the requested destination space' },
        403,
      )
    let after: ProjectListCursor | null = null
    try {
      after = query.data.after ? decodeProjectListCursor(query.data.after) : null
    } catch {
      return context.json({ error: 'project after cursor is invalid; restart without after' }, 400)
    }
    const items = await deps.readProjects({ ...tenant, limit: query.data.limit, after })
    return context.json(
      pageRecordItems(
        items,
        query.data.limit,
        (item) => ({ spaceId: item.spaceId, name: item.name }),
        false,
        encodeProjectListCursor,
      ),
    )
  })
  app.put('/v1/projects', async (context) => {
    const tenant = helpers.scope(context)
    if (!tenant) return helpers.noSpace(context)
    const body = projectUpsertSchema.safeParse(await context.req.json().catch(() => null))
    if (!body.success) return context.json({ error: 'invalid project upsert' }, 400)
    try {
      return context.json(await deps.upsertProject({ ...tenant, ...body.data }))
    } catch (error) {
      return helpers.writeError(context, error)
    }
  })
  app.post('/v1/projects/:id/retire', async (context) => {
    const tenant = helpers.scope(context)
    if (!tenant) return helpers.noSpace(context)
    const id = z.string().uuid().safeParse(context.req.param('id'))
    if (!id.success) return context.json({ error: 'project id is required' }, 400)
    try {
      return context.json(await deps.retireProject({ ...tenant, id: id.data }))
    } catch (error) {
      return helpers.writeError(context, error)
    }
  })
  app.post('/v1/projects/:id/purge', async (context) => {
    const tenant = helpers.scope(context)
    if (!tenant) return helpers.noSpace(context)
    const id = z.string().uuid().safeParse(context.req.param('id'))
    const body = z
      .object({ confirmation: z.string().min(1) })
      .safeParse(await context.req.json().catch(() => null))
    if (!id.success || !body.success)
      return context.json({ error: 'project id and confirmation are required' }, 400)
    try {
      const identity = context.get('identity')
      return context.json(
        await deps.purgeProject({
          ...tenant,
          spaceIds: identity.memberships.map((membership) => String(membership.space_id)),
          id: id.data,
          confirmation: body.data.confirmation,
        }),
      )
    } catch (error) {
      return helpers.writeError(context, error)
    }
  })
}
