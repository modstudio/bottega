import type { RecordLifecycleRouteDeps } from '../orchestrator/src/record/record-api-lifecycle-routes.ts'
import type { RecordIdentity } from '../orchestrator/src/record/record-auth.ts'
import type { RecordProjectUpsertInput } from '../orchestrator/src/record/record-projects.ts'
import { RecordTaskFlowError } from '../orchestrator/src/record/record-task-flow.ts'
import { RECORD_TASK_FLOW_NOT_FOUND_MESSAGE } from '../orchestrator/src/record/record-task-flow-contract.ts'
import { idleRecordApiDeps, idleSubjectDeps } from '../orchestrator/test/fixtures/record-api.ts'
import { recordApiTestApp } from '../orchestrator/test/fixtures/record-api-app.ts'
import { memoryLifecycleRecord } from '../orchestrator/test/fixtures/record-api-lifecycle.ts'
import type { RecordProject } from '../shared/record-project-contract.ts'

export const SMOKE_RECORD_TOKEN = 'smoke-record-token'
export const SMOKE_RECORD_SPACE = 'smoke-record'
export const SMOKE_TASK_PREFIX = 'PROBE'
export const SMOKE_TASK_KEY = `${SMOKE_TASK_PREFIX}-1091`
const spaceId = '01990000-0000-7000-8000-000000000001'
const identity: RecordIdentity = {
  user: {
    id: '01990000-0000-7000-8000-000000000002',
    email: 'smoke@example.invalid',
    emailVerified: true,
  },
  activeSpaceId: spaceId,
  personalSpaceId: spaceId,
  memberships: [
    {
      space_id: spaceId,
      slug: SMOKE_RECORD_SPACE,
      name: 'Smoke Record',
      role: 'owner',
      permission: 'write',
    },
  ],
}

function lifecycleRoutes(
  record: ReturnType<typeof memoryLifecycleRecord>,
  projectId: () => string | undefined,
) {
  const { client } = record
  return {
    openLifecycleChange: async (input) => {
      if (input.projectId !== projectId() || input.taskKey !== SMOKE_TASK_KEY)
        throw new Error('unknown smoke project or task key')
      return { kind: 'ok', change: await client.openLifecycleChange(input) }
    },
    listLifecycleChanges: async ({ projectId, taskKey, number, open, after, limit }) =>
      (await client.listLifecycleChanges({ projectId, taskKey: taskKey ?? undefined })).items
        .filter(
          (change) =>
            (number === undefined || change.number === number) &&
            (!open || change.outcome === null) &&
            (!after || change.id > after),
        )
        .sort((a, b) => a.id.localeCompare(b.id))
        .slice(0, limit + 1),
    getLifecycleChange: ({ id }) => client.getLifecycleChange(id),
    listLifecycleAttempts: async ({ changeId }) =>
      (await client.listLifecycleAttempts({ changeId })).items,
    listLifecycleResources: async ({ changeId }) =>
      (await client.listLifecycleResources({ changeId })).items,
    listLifecycleClaims: async ({ resourceId }) =>
      (await client.listLifecycleClaims({ resourceId })).items,
    takeLifecycleLease: ({ id, ...input }) => client.takeLifecycleLease(id, input),
    renewLifecycleLease: async () => (await client.renewLifecycleLease()).leaseUntil,
    releaseLifecycleLease: async ({ id, ...input }) =>
      (await client.releaseLifecycleLease(id, input)).released,
    writeLifecycleAttempt: ({ changeId, ...input }) =>
      client.writeLifecycleAttempt(changeId, input),
    writeLifecycleResourceIntent: async ({ changeId, ...input }) => ({
      kind: 'ok',
      resource: await client.writeLifecycleResourceIntent(changeId, input),
    }),
    writeLifecycleResourceObservation: async ({ id, ...input }) => ({
      kind: 'ok',
      resource: await client.writeLifecycleResourceObservation(id, input),
    }),
    takeLifecycleClaim: async ({ resourceId, ...input }) => ({
      kind: 'ok',
      claim: await client.takeLifecycleClaim(resourceId, input),
    }),
    clearLifecycleClaim: async ({ id }) => ({
      kind: 'ok',
      claim: await client.clearLifecycleClaim(id),
    }),
  } satisfies Partial<RecordLifecycleRouteDeps>
}

function projectRow(input: RecordProjectUpsertInput): RecordProject {
  return {
    ...input,
    spaceId,
    spaceName: 'Smoke Record',
    keyPrefixes: Array.isArray(input.settings.keyPrefixes) ? input.settings.keyPrefixes : [],
    managedContext: false,
    landingBranch: typeof input.settings.trunk === 'string' ? input.settings.trunk : null,
    color: null,
    colorDark: null,
    revision: (input.expectedRevision ?? 0) + 1,
  }
}

export function serveSmokeRecord(hostname: string, writingProject: string) {
  const projects = new Map<string, RecordProject>()
  const lifecycle = memoryLifecycleRecord()
  const app = recordApiTestApp(
    null,
    {
      ...idleSubjectDeps(),
      ...idleRecordApiDeps(),
      ...lifecycleRoutes(lifecycle, () => projects.get(writingProject)?.id),
      readTaskFlow: async () => {
        throw new RecordTaskFlowError(RECORD_TASK_FLOW_NOT_FOUND_MESSAGE)
      },
      listTaskFlowStages: async () => ({ items: [], truncated: false, nextCursor: null }),
      listLifecycleFlows: async () => [],
      readQuestions: async () => ({ items: [] }),
      readProjects: async () => [...projects.values()],
      upsertProject: async (input: RecordProjectUpsertInput) => {
        const row = projectRow(input)
        projects.set(row.name, row)
        return { id: row.id, name: row.name, revision: row.revision }
      },
    },
    {
      readSession: async (headers: Headers) =>
        headers.get('authorization') === `Bearer ${SMOKE_RECORD_TOKEN}` ? identity : null,
    },
  )
  return {
    server: Bun.serve({
      hostname,
      port: 0,
      fetch: async (request) => {
        const response = await app.fetch(request)
        if (!response.ok)
          console.error(
            `smoke record: ${request.method} ${request.url} answered ${response.status} ${await response.clone().text()}`,
          )
        return response
      },
    }),
    trees: lifecycle.trees,
  }
}
