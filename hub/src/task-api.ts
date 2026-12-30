import { hostedApiFetch } from '../../shared/bounded-fetch.ts'
import { PLATFORM_SLUG } from '../../shared/brand.ts'
import { HOSTED_DAY_TABLE } from '../../shared/hosted-hub-tables.ts'
import { hasRecordIdShape } from '../../shared/record-id.ts'
import type { RecordSpaceMembership } from '../../shared/record-space-membership.ts'
import {
  recordRequestNature,
  recordSpaceAccessDecision,
} from '../../shared/record-space-request.ts'
import type { HostedRouteConfig } from './hosted-route-config.ts'
import {
  assertAuthenticatedIdentity,
  identityRefusal,
  refusedSpaceResponse,
  taskSpaceIdentity,
} from './hosted-route-identity.ts'
import { listHostedDocumentPage } from './hosted-task-document-list.ts'
import { listHostedPreviousVersions } from './hosted-task-document-revision.ts'
import { listHostedTasks } from './hosted-task-list.ts'
import { hostedTaskPresence, softDeleteHostedTasks } from './hosted-task-prune.ts'
import {
  createHostedDocument,
  createHostedTask,
  getHostedTask,
  lookupHostedTasks,
  TASK_LOOKUP_KEY_LIMIT,
} from './hosted-tasks.ts'
import {
  hostedRequirementsPlace,
  hostedShapeResponse,
  judgedHostedDocument,
  judgedHostedTask,
} from './hosted-write-shape.ts'
import { PUSHABLE_HUB_CHANGE_TABLES, PUSHABLE_HUB_DELETE_ACCEPTANCE } from './push-contract.ts'

const TEST_REFUSAL = `${PLATFORM_SLUG} task API refuses real identity and database clients unless stubs are injected in tests`

type Dependencies = {
  fetch?: (input: string, init?: RequestInit) => Promise<Response>
  list?: typeof listHostedTasks
  get?: typeof getHostedTask
  create?: typeof createHostedTask
  createDocument?: typeof createHostedDocument
  documentVersions?: typeof listHostedPreviousVersions
  documents?: typeof listHostedDocumentPage
  presence?: typeof hostedTaskPresence
  lookup?: typeof lookupHostedTasks
  deleteTasks?: typeof softDeleteHostedTasks
}

const json = (value: unknown, status = 200) => Response.json(value, { status })
const bodyOf = (request: Request) =>
  request.json().catch(() => null) as Promise<Record<string, unknown> | null>

const call = <T>(stub: T | undefined, real: T): T => {
  if (process.env.NODE_ENV === 'test' && !stub) throw new Error(TEST_REFUSAL)
  return stub ?? real
}

const DOCUMENT_LIST_PATH = '/v1/tasks/documents'
const DOCUMENT_VERSIONS_PATH = /^\/v1\/tasks\/documents\/([^/]+)\/versions$/

function taskRouteHonorsRequestedSpace(method: string, pathname: string): boolean {
  if (recordRequestNature(method) === 'write') return true
  if (method === 'GET' && (pathname === '/v1/tasks' || pathname === DOCUMENT_LIST_PATH)) return true
  if (method === 'GET')
    return (
      DOCUMENT_VERSIONS_PATH.test(pathname) ||
      (/^\/v1\/tasks\/[^/]+$/.test(pathname) && pathname !== '/v1/tasks/identity')
    )
  return false
}

type RouteContext = {
  request: Request
  url: URL
  config: HostedRouteConfig
  dependencies: Dependencies
  who: {
    userId: string
    userName: string | null
    spaceId: string
    spaceIds: string[]
    memberships: RecordSpaceMembership[]
  }
  body: Record<string, unknown> | null
  keyMatch: RegExpExecArray | null
  documentsMatch: RegExpExecArray | null
}

async function readRoute(ctx: RouteContext): Promise<Response | null> {
  const { request, url, config, dependencies, who, keyMatch } = ctx
  if (request.method === 'GET' && url.pathname === '/v1/tasks')
    return json(
      await call(dependencies.list, listHostedTasks)(config.recordDatabaseUrl, who, {
        project: url.searchParams.get('project') ?? undefined,
        status: url.searchParams.get('status') ?? undefined,
        parent: url.searchParams.get('parent') ?? undefined,
        updatedSince: url.searchParams.get('updatedSince') ?? undefined,
        cursor: url.searchParams.get('cursor') ?? undefined,
        limit: url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : undefined,
        includeDeleted: url.searchParams.get('includeDeleted') === 'true',
      }),
    )
  if (request.method === 'GET' && DOCUMENT_VERSIONS_PATH.test(url.pathname))
    return documentVersionsRoute(ctx)
  // Before the task-key match, which would read `documents` as a key.
  if (request.method === 'GET' && url.pathname === DOCUMENT_LIST_PATH)
    return json(
      await call(dependencies.documents, listHostedDocumentPage)(config.recordDatabaseUrl, who, {
        project: url.searchParams.get('project') ?? undefined,
        cursor: url.searchParams.get('cursor') ?? undefined,
        limit: url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : undefined,
      }),
    )
  if (request.method !== 'GET' || !keyMatch) return null
  const value = await call(dependencies.get, getHostedTask)(
    config.recordDatabaseUrl,
    who,
    decodeURIComponent(keyMatch[1]!),
  )
  return value ? json(value) : json({ error: 'task not found' }, 404)
}

async function documentVersionsRoute(ctx: RouteContext): Promise<Response> {
  const { url, config, dependencies, who } = ctx
  const documentId = decodeURIComponent(DOCUMENT_VERSIONS_PATH.exec(url.pathname)![1]!)
  if (!hasRecordIdShape(documentId)) return json({ error: 'document not found' }, 404)
  try {
    return json(
      await call(dependencies.documentVersions, listHostedPreviousVersions)(
        config.recordDatabaseUrl,
        who,
        documentId,
        {
          cursor: url.searchParams.get('cursor') ?? undefined,
          version: url.searchParams.get('version') ?? undefined,
        },
      ),
    )
  } catch (error) {
    return json({ error: (error as Error).message }, 400)
  }
}

async function taskWriteRoute(ctx: RouteContext): Promise<Response | null> {
  const { request, url, config, dependencies, who, body } = ctx
  const bulk = await taskBulkRoute(ctx)
  if (bulk) return bulk
  if (request.method === 'POST' && url.pathname === '/v1/tasks')
    return json(
      await call(dependencies.create, createHostedTask)(
        config.recordDatabaseUrl,
        who,
        judgedHostedTask(body) as Parameters<typeof createHostedTask>[2],
      ),
      201,
    )
  return null
}

async function taskBulkRoute(ctx: RouteContext): Promise<Response | null> {
  const { request, url, config, dependencies, who, body } = ctx
  if (request.method === 'POST' && url.pathname === '/v1/tasks/lookup') {
    const lookup = taskLookupBody(body)
    if (!lookup)
      return json(
        { error: `task lookup requires a project and 1-${TASK_LOOKUP_KEY_LIMIT} keys` },
        400,
      )
    return json(
      await call(dependencies.lookup, lookupHostedTasks)(
        config.recordDatabaseUrl,
        who,
        lookup.project,
        lookup.keys,
      ),
    )
  }
  if (request.method === 'POST' && url.pathname === '/v1/tasks/presence')
    return json(
      await call(dependencies.presence, hostedTaskPresence)(
        config.recordDatabaseUrl,
        who,
        Array.isArray(body?.pairs)
          ? (body.pairs as Array<{ space_id: string; key: string }>).filter(
              (pair) => typeof pair?.space_id === 'string' && typeof pair?.key === 'string',
            )
          : [],
      ),
    )
  if (request.method === 'DELETE' && url.pathname === '/v1/tasks')
    return json(
      await call(dependencies.deleteTasks, softDeleteHostedTasks)(
        config.recordDatabaseUrl,
        who,
        Array.isArray(body?.ids)
          ? body.ids.filter((id): id is string => typeof id === 'string')
          : [],
        typeof body?.confirmation === 'number' ? body.confirmation : undefined,
      ),
    )
  return null
}

function taskLookupBody(body: Record<string, unknown> | null) {
  if (typeof body?.project !== 'string' || !Array.isArray(body.keys)) return null
  const keys = body.keys.filter((key): key is string => typeof key === 'string')
  if (!body.project || keys.length !== body.keys.length || !keys.length) return null
  if (keys.length > TASK_LOOKUP_KEY_LIMIT) return null
  return { project: body.project, keys: keys.map((key) => key.toUpperCase()) }
}

async function childWriteRoute(ctx: RouteContext): Promise<Response | null> {
  const { request, config, dependencies, who, body, documentsMatch } = ctx
  if (request.method === 'POST' && documentsMatch) {
    const row = judgedHostedDocument(body)
    const key = decodeURIComponent(documentsMatch[1]!)
    const value = await call(dependencies.createDocument, createHostedDocument)(
      config.recordDatabaseUrl,
      who,
      key,
      row as Parameters<typeof createHostedDocument>[3],
      hostedRequirementsPlace(body, key),
    )
    return value ? json(value, 201) : json({ error: 'task not found' }, 404)
  }
  return null
}

export async function taskApi(
  request: Request,
  config: HostedRouteConfig,
  dependencies: Dependencies = {},
): Promise<Response | null> {
  const url = new URL(request.url)
  if (!url.pathname.startsWith('/v1/tasks')) return null
  if (process.env.NODE_ENV === 'test' && !dependencies.fetch) throw new Error(TEST_REFUSAL)
  const keyMatch = /^\/v1\/tasks\/([^/]+)$/.exec(url.pathname)
  const documentsMatch = /^\/v1\/tasks\/([^/]+)\/documents$/.exec(url.pathname)
  const honorRequestedSpace = taskRouteHonorsRequestedSpace(request.method, url.pathname)
  const who = await taskSpaceIdentity(
    request,
    config.recordApiUrl,
    (dependencies.fetch ?? hostedApiFetch) as typeof fetch,
    honorRequestedSpace,
    { counter: config.noDestinationWriteCounter, database: () => config.recordDatabaseUrl },
  )
  const refusal = identityRefusal(who)
  if (refusal) return refusal
  if (who.kind === 'refused-space') return refusedSpaceResponse(who.refusedSpace)
  assertAuthenticatedIdentity(who)
  const access = recordSpaceAccessDecision(
    request.method === 'POST' && url.pathname === '/v1/tasks/lookup'
      ? 'read'
      : recordRequestNature(request.method),
    who.spaceId,
    who.memberships,
  )
  if (!access.allowed) return json({ error: access.error, remedy: access.remedy }, 403)
  if (request.method === 'GET' && url.pathname === '/v1/tasks/identity')
    return json({
      userId: who.userId,
      userName: who.userName,
      activeSpaceId: who.spaceId,
      memberships: who.memberships,
      capabilities: {
        projectNoteCounters: true,
        targetSpaceNotes: true,
        noteTriageStaleness: true,
        recordChanges: true,
        spacePush: true,
        spacePushTables: PUSHABLE_HUB_CHANGE_TABLES,
        dayDelete: PUSHABLE_HUB_DELETE_ACCEPTANCE[HOSTED_DAY_TABLE],
        spaceIdentitySet: true,
      },
    })
  const body = request.method === 'GET' ? null : await bodyOf(request)
  try {
    const context: RouteContext = {
      request,
      url,
      config,
      dependencies,
      who,
      body,
      keyMatch,
      documentsMatch,
    }
    const response =
      (await readRoute(context)) ??
      (await taskWriteRoute(context)) ??
      (await childWriteRoute(context))
    if (response) return response
    return new Response('not found', { status: 404 })
  } catch (error) {
    return hostedShapeResponse(error) ?? json({ error: (error as Error).message }, 409)
  }
}
