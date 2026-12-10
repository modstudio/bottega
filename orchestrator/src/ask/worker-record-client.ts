// concern: confined worker hosted-record client
/** Reads existing hosted task routes with a host-owned credential that never enters the worker. */

import { hostedApiFetch } from '../../../shared/bounded-fetch.ts'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  hostedJsonFailureMessage,
  hostedStatusMessage,
  jsonBody,
} from '../../../shared/http-json.ts'
import { readMachineValue } from '../../../shared/machine-config.ts'
import { resolveRecordApiUrl } from '../../../shared/record-api-url.ts'
import { recordRequestHeaders } from '../../../shared/record-request-headers.ts'
import { readRecordSessionTokenAsync } from '../../../shared/record-session.ts'
import { RecordApiRequestError, responseCode } from '../record/record-api-client-response.ts'
import { recordTaskFlowClient } from '../record/record-api-client-task-flow.ts'
import type {
  HostedTaskFlowStageById,
  HostedTaskFlowTextById,
} from '../record/record-task-flow-contract.ts'

export type WorkerHostedTaskDetail = {
  task: Record<string, unknown> & {
    id: string
    key: string
    projectId?: string | null
    parent_id?: string | null
    parent_key?: string | null
  }
  comments: Array<Record<string, unknown>>
  documents: Array<
    Record<string, unknown> & { id: string; task_id?: string | null; task_key: string }
  >
}

type WorkerRecordCredential = () => Promise<string | null>

/** The one credential seam for hosted worker reads; swapping it leaves broker policy unchanged. */
const workerRecordCredential: WorkerRecordCredential = () => readRecordSessionTokenAsync()

export type WorkerRecordClient = {
  task(identity: string, spaceId: string): Promise<WorkerHostedTaskDetail>
  workflowText(id: string, spaceId: string): Promise<HostedTaskFlowTextById | null>
  workflowStage(id: string, spaceId: string): Promise<HostedTaskFlowStageById | null>
}

type WorkerRecordClientDependencies = {
  credential?: WorkerRecordCredential
  fetch?: typeof fetch
  hubBaseUrl?: string
  recordApiBaseUrl?: string
}

function requiredHubBaseUrl(override?: string): string {
  const configured = override ?? readMachineValue('hub.url')
  if (!configured)
    throw new Error(
      `hosted record is not configured; set it with \`${PLATFORM_SLUG} machine config set --machine hub.url <url>\``,
    )
  return configured.replace(/\/$/, '')
}

/** Select the only service that owns a confined worker record-read route. */
export function workerRecordBaseUrl(
  path: string,
  hubBaseUrl: string,
  recordApiBaseUrl: string,
): string {
  if (path.startsWith('/v1/task-flow/')) return recordApiBaseUrl
  if (path.startsWith('/v1/tasks/')) return hubBaseUrl
  throw new Error(`worker record route has no configured base: ${path}`)
}

function errorMessage(value: unknown, status: number, url: string): string {
  if (value && typeof value === 'object' && 'error' in value && typeof value.error === 'string')
    return `${hostedStatusMessage(url, status)}: ${value.error}`
  return hostedStatusMessage(url, status)
}

export function createWorkerRecordClient(
  dependencies: WorkerRecordClientDependencies = {},
): WorkerRecordClient {
  const hubBaseUrl = requiredHubBaseUrl(dependencies.hubBaseUrl)
  const recordApiBaseUrl = (dependencies.recordApiBaseUrl ?? resolveRecordApiUrl()).replace(
    /\/$/,
    '',
  )
  const readCredential = dependencies.credential ?? workerRecordCredential
  const request = async <T>(
    path: string,
    init: RequestInit & {
      schema?: (body: unknown) => T
      destinationSpaceId?: string
    } = {},
  ): Promise<T> => {
    const token = await readCredential()
    if (!token) throw new Error('record session is missing or expired on the ask host')
    const headers = new Headers(init.headers)
    for (const [name, value] of recordRequestHeaders({
      bearerToken: token,
      destinationSpaceId: init.destinationSpaceId,
    })) {
      headers.set(name, value)
    }
    const baseUrl = workerRecordBaseUrl(path, hubBaseUrl, recordApiBaseUrl)
    const url = `${baseUrl}${path}`
    const response = await (dependencies.fetch ?? hostedApiFetch)(url, {
      ...init,
      headers,
    })
    const body = await jsonBody(response, url)
    const value = body.ok ? body.value : null
    if (!response.ok)
      throw new RecordApiRequestError(
        errorMessage(value, response.status, url),
        response.status >= 500 ? 'server' : 'refused',
        response.status,
        responseCode(value),
      )
    if (!body.ok) throw new Error(hostedJsonFailureMessage(body))
    return init.schema ? init.schema(value) : (value as T)
  }
  const taskFlow = recordTaskFlowClient(request)
  return {
    task: (identity, spaceId) =>
      request(`/v1/tasks/${encodeURIComponent(identity)}`, { destinationSpaceId: spaceId }),
    workflowText: (id, spaceId) => taskFlow.readTaskFlowText!(id, { destinationSpaceId: spaceId }),
    workflowStage: (id, spaceId) =>
      taskFlow.readTaskFlowStage!(id, { destinationSpaceId: spaceId }),
  }
}
