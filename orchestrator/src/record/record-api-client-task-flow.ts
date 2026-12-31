// concern: hosted task-flow client

import { REVISION_CONFLICT_CODE } from '../../../shared/revision-conflict-code.ts'
import { revisionConflictErrorFromRecordApiError } from '../doc/doc-revision-conflict.ts'
import type { RecordLifecycleClient } from './record-api-client-lifecycle.ts'
import type { RecordRequestDestination, RecordWriteDestination } from './record-api-client-paths.ts'
import { isAbsentRecordKeyedRead, RecordApiRequestError } from './record-api-client-response.ts'
import type { RecordIdentity } from './record-auth.ts'
import {
  type HostedTaskFlow,
  type HostedTaskFlowObligationById,
  type HostedTaskFlowProjectReferenceCounts,
  type HostedTaskFlowStageById,
  type HostedTaskFlowStageList,
  type HostedTaskFlowStageSummaries,
  type HostedTaskFlowTextById,
  hostedTaskFlowObligationByIdSchema,
  hostedTaskFlowProjectReferenceCountsSchema,
  hostedTaskFlowSchema,
  hostedTaskFlowStageByIdSchema,
  hostedTaskFlowStageListSchema,
  hostedTaskFlowStageSummariesSchema,
  hostedTaskFlowTextByIdSchema,
  type TaskFlowPresenceInput,
  type TaskFlowPresenceResult,
  type TaskFlowReadQueryInput,
  type TaskFlowStageListQueryInput,
  type TaskFlowStageSummariesInput,
  taskFlowPresenceResultSchema,
} from './record-task-flow-contract.ts'
import {
  type TaskFlowAdoptResult,
  type TaskFlowComposeResult,
  type TaskFlowImportResult,
  type TaskFlowIntent,
  type TaskFlowIntentInput,
  type TaskFlowWriteResult,
  taskFlowAdoptResultSchema,
  taskFlowComposeResultSchema,
  taskFlowHandoffResultSchema,
  taskFlowImportResultSchema,
  taskFlowWriteResultSchema,
} from './record-task-flow-write-contract.ts'

type Request = <T>(
  path: string,
  init?: RequestInit & { schema?: (body: unknown) => T; destinationSpaceId?: string },
) => Promise<T>
type TaskFlowStageListClientInput = Omit<
  TaskFlowStageListQueryInput,
  'keyless' | 'primaryInstance' | 'unlinked' | 'linked'
> & {
  keyless?: true
  primaryInstance?: true
  unlinked?: true
  linked?: true
}
const TASK_FLOW_WRITE_REFUSAL =
  'record API predates task-flow writes; release hosted-api, then retry'
export type RecordTaskFlowClient = Partial<RecordLifecycleClient> & {
  whoami?(): Promise<RecordIdentity>
  readTaskFlow?(
    selector: TaskFlowReadQueryInput,
    destination?: RecordRequestDestination,
  ): Promise<HostedTaskFlow>
  listTaskFlowStages?(
    selector: Omit<TaskFlowStageListClientInput, 'limit'> & { limit?: number },
    destination?: RecordRequestDestination,
  ): Promise<HostedTaskFlowStageList>
  readTaskFlowProjectReferenceCounts?(
    projectId: string,
    destination?: RecordRequestDestination,
  ): Promise<HostedTaskFlowProjectReferenceCounts>
  readTaskFlowPresence?(
    input: TaskFlowPresenceInput,
    destination?: RecordRequestDestination,
  ): Promise<TaskFlowPresenceResult>
  readTaskFlowStageSummaries?(
    input: TaskFlowStageSummariesInput,
    destination?: RecordRequestDestination,
  ): Promise<HostedTaskFlowStageSummaries>
  readTaskFlowStage?(
    id: string,
    destination?: RecordRequestDestination,
  ): Promise<HostedTaskFlowStageById | null>
  readTaskFlowText?(
    id: string,
    destination?: RecordRequestDestination,
  ): Promise<HostedTaskFlowTextById | null>
  readTaskFlowObligation?(
    id: string,
    destination?: RecordRequestDestination,
  ): Promise<HostedTaskFlowObligationById | null>
  composeTaskFlow?(
    input: TaskFlowIntentInput<'compose'>,
    destination: RecordWriteDestination,
  ): Promise<TaskFlowComposeResult>
  importTaskFlow?(
    input: TaskFlowIntentInput<'import'>,
    destination: RecordWriteDestination,
  ): Promise<TaskFlowImportResult>
  updateTaskFlowStage?(
    input: TaskFlowIntentInput<'stage-update'>,
    destination: RecordWriteDestination,
  ): Promise<TaskFlowWriteResult>
  repinTaskFlow?(
    input: TaskFlowIntentInput<'repin'>,
    destination: RecordWriteDestination,
  ): Promise<TaskFlowWriteResult>
  advanceTaskFlow?(
    input: TaskFlowIntentInput<'advance'>,
    destination: RecordWriteDestination,
  ): Promise<TaskFlowWriteResult>
  awaitTaskFlowRuling?(
    input: TaskFlowIntentInput<'await-ruling'>,
    destination: RecordWriteDestination,
  ): Promise<TaskFlowWriteResult>
  abandonTaskFlow?(
    input: TaskFlowIntentInput<'abandon'>,
    destination: RecordWriteDestination,
  ): Promise<TaskFlowWriteResult>
  handoffTaskFlow?(
    input: TaskFlowIntentInput<'handoff'>,
    destination: RecordWriteDestination,
  ): Promise<import('./record-task-flow-write-contract.ts').TaskFlowIntentResult<'handoff'>>
  adoptTaskFlow?(
    input: TaskFlowIntentInput<'adopt'>,
    destination: RecordWriteDestination,
  ): Promise<TaskFlowAdoptResult>
  attachTaskFlowText?(
    input: TaskFlowIntentInput<'attach-text'>,
    destination: RecordWriteDestination,
  ): Promise<TaskFlowWriteResult>
  deleteTaskFlowText?(
    input: TaskFlowIntentInput<'delete-text'>,
    destination: RecordWriteDestination,
  ): Promise<TaskFlowWriteResult>
  copyTaskFlowText?(
    input: TaskFlowIntentInput<'copy-text'>,
    destination: RecordWriteDestination,
  ): Promise<TaskFlowWriteResult>
}
async function readById<T>(
  request: Request,
  path: string,
  schema: (body: unknown) => T,
  destination?: RecordRequestDestination,
): Promise<T | null> {
  try {
    return await request(path, { ...destination, schema })
  } catch (error) {
    if (isAbsentRecordKeyedRead(error)) return null
    throw error
  }
}
async function write<K extends TaskFlowIntent, T>(
  request: Request,
  intent: K,
  input: TaskFlowIntentInput<K>,
  schema: (body: unknown) => T,
  destination: RecordWriteDestination,
): Promise<T> {
  try {
    return await request(`/v1/task-flow/${intent}`, {
      method: 'POST',
      body: JSON.stringify(input),
      ...destination,
      schema,
    })
  } catch (error) {
    if (error instanceof RecordApiRequestError && error.code === REVISION_CONFLICT_CODE)
      throw revisionConflictErrorFromRecordApiError(error)
    if (
      error &&
      typeof error === 'object' &&
      'status' in error &&
      (error.status === 404 || error.status === 405)
    )
      throw new Error(TASK_FLOW_WRITE_REFUSAL)
    throw error
  }
}
function taskFlowReadClient(request: Request): Partial<RecordTaskFlowClient> {
  return {
    readTaskFlow: (selector, destination) => {
      const query = new URLSearchParams()
      if (selector.taskKey) query.set('taskKey', selector.taskKey)
      if (selector.flowRecordId) query.set('flowRecordId', selector.flowRecordId)
      if (selector.taskId) query.set('taskId', selector.taskId)
      return request(`/v1/task-flow?${query}`, {
        ...destination,
        schema: (body) => hostedTaskFlowSchema.parse(body),
      })
    },
    listTaskFlowStages: (selector, destination) => {
      const query = taskFlowStageListSearchParams(selector)
      return request(`/v1/task-flow/stages?${query}`, {
        ...destination,
        schema: (body) => hostedTaskFlowStageListSchema.parse(body),
      })
    },
    readTaskFlowProjectReferenceCounts: (projectId, destination) => {
      const query = new URLSearchParams({ projectId })
      return request(`/v1/task-flow/project-reference-counts?${query}`, {
        ...destination,
        schema: (body) => hostedTaskFlowProjectReferenceCountsSchema.parse(body),
      })
    },
    readTaskFlowPresence: (input, destination) =>
      request('/v1/task-flow/presence', {
        method: 'POST',
        body: JSON.stringify(input),
        ...destination,
        schema: (body) => taskFlowPresenceResultSchema.parse(body),
      }),
    readTaskFlowStageSummaries: async (input, destination) => {
      try {
        return await request('/v1/task-flow/stage-summaries', {
          method: 'POST',
          body: JSON.stringify(input),
          ...destination,
          schema: (body) => hostedTaskFlowStageSummariesSchema.parse(body),
        })
      } catch (error) {
        if (
          error &&
          typeof error === 'object' &&
          'status' in error &&
          (error.status === 404 || error.status === 405)
        ) {
          const detail = error instanceof Error ? error.message : String(error)
          throw new Error(
            `${detail}; deploy the hosted API with \`scripts/deploy/hosted api\`, then retry`,
            { cause: error },
          )
        }
        throw error
      }
    },
    readTaskFlowStage: (id, destination) =>
      readById(
        request,
        `/v1/task-flow/stages/${encodeURIComponent(id)}`,
        (body) => hostedTaskFlowStageByIdSchema.parse(body),
        destination,
      ),
    readTaskFlowText: (id, destination) =>
      readById(
        request,
        `/v1/task-flow/texts/${encodeURIComponent(id)}`,
        (body) => hostedTaskFlowTextByIdSchema.parse(body),
        destination,
      ),
    readTaskFlowObligation: (id, destination) =>
      readById(
        request,
        `/v1/task-flow/obligations/${encodeURIComponent(id)}`,
        (body) => hostedTaskFlowObligationByIdSchema.parse(body),
        destination,
      ),
  }
}

function taskFlowStageListSearchParams(
  selector: Parameters<NonNullable<RecordTaskFlowClient['listTaskFlowStages']>>[0],
): URLSearchParams {
  const query = new URLSearchParams()
  const strings = {
    projectId: selector.projectId,
    sessionId: selector.sessionId,
    taskKey: selector.taskKey,
    workflow: selector.workflow,
    mode: selector.mode,
    workflowKey: selector.workflowKey,
    taskId: selector.taskId,
    openedMachineId: selector.openedMachineId,
    view: selector.view,
    order: selector.order,
    cursor: selector.cursor,
  }
  for (const [name, value] of Object.entries(strings))
    if (value !== undefined) query.set(name, value)
  if (selector.number !== undefined) query.set('number', String(selector.number))
  for (const state of selector.states ?? []) query.append('state', state)
  for (const workflowKey of selector.workflowKeys ?? []) query.append('workflowKeys', workflowKey)
  for (const name of ['keyless', 'primaryInstance', 'unlinked', 'linked'] as const)
    if (selector[name]) query.set(name, 'true')
  if (selector.limit !== undefined) query.set('limit', String(selector.limit))
  return query
}

function taskFlowWriteClient(request: Request): Partial<RecordTaskFlowClient> {
  return {
    composeTaskFlow: (input, destination) =>
      write(
        request,
        'compose',
        input,
        (body) => taskFlowComposeResultSchema.parse(body),
        destination,
      ),
    updateTaskFlowStage: (input, destination) =>
      write(
        request,
        'stage-update',
        input,
        (body) => taskFlowWriteResultSchema.parse(body),
        destination,
      ),
    repinTaskFlow: (input, destination) =>
      write(request, 'repin', input, (body) => taskFlowWriteResultSchema.parse(body), destination),
    advanceTaskFlow: (input, destination) =>
      write(
        request,
        'advance',
        input,
        (body) => taskFlowWriteResultSchema.parse(body),
        destination,
      ),
    awaitTaskFlowRuling: (input, destination) =>
      write(
        request,
        'await-ruling',
        input,
        (body) => taskFlowWriteResultSchema.parse(body),
        destination,
      ),
    abandonTaskFlow: (input, destination) =>
      write(
        request,
        'abandon',
        input,
        (body) => taskFlowWriteResultSchema.parse(body),
        destination,
      ),
    handoffTaskFlow: (input, destination) =>
      write(
        request,
        'handoff',
        input,
        (body) => taskFlowHandoffResultSchema.parse(body),
        destination,
      ),
    adoptTaskFlow: (input, destination) =>
      write(request, 'adopt', input, (body) => taskFlowAdoptResultSchema.parse(body), destination),
    attachTaskFlowText: (input, destination) =>
      write(
        request,
        'attach-text',
        input,
        (body) => taskFlowWriteResultSchema.parse(body),
        destination,
      ),
    deleteTaskFlowText: (input, destination) =>
      write(
        request,
        'delete-text',
        input,
        (body) => taskFlowWriteResultSchema.parse(body),
        destination,
      ),
    copyTaskFlowText: (input, destination) =>
      write(
        request,
        'copy-text',
        input,
        (body) => taskFlowWriteResultSchema.parse(body),
        destination,
      ),
  }
}

function taskFlowImportClient(request: Request): Partial<RecordTaskFlowClient> {
  return {
    importTaskFlow: (input, destination) =>
      write(
        request,
        'import',
        input,
        (body) => taskFlowImportResultSchema.parse(body),
        destination,
      ),
  }
}

export const recordTaskFlowClient = (request: Request): RecordTaskFlowClient => ({
  ...taskFlowReadClient(request),
  ...taskFlowWriteClient(request),
  ...taskFlowImportClient(request),
})
