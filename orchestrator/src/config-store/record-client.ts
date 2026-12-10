// concern: config-store-record-client
/** Extends the shared config_value reader with orchestrator-owned writes. */

import {
  type ConfigValue,
  type ConfigValueAddress,
  type ConfigValueDestination,
  type ConfigValueRecordReadClient,
  createConfigValueRecordReadClient,
} from '../../../shared/config-store-read.ts'
import { recordRequestHeaders } from '../../../shared/record-request-headers.ts'

export type { ConfigValue, ConfigValueAddress, ConfigValueDestination }

export type ConfigValueWrite = ConfigValueAddress &
  Pick<ConfigValue, 'variable' | 'type'> & {
    reachSpaceIds?: string[] | null
    plainValue?: string | null
    envelope?: string | null
    dekId?: string | null
    hint?: string | null
    expectedRowVersion: number | null
  }

type Transport = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>

export class ConfigValueRecordClientError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.name = 'ConfigValueRecordClientError'
    this.status = status
  }
}

export function createConfigValueRecordClient(input: {
  baseUrl: string
  token: string
  transport?: Transport
}) {
  const transport = input.transport ?? fetch
  const reader = createConfigValueRecordReadClient(input)
  const request = async <T>(path: string, init: RequestInit & ConfigValueDestination) => {
    const headers = recordRequestHeaders({
      bearerToken: input.token,
      destinationSpaceId: init.destinationSpaceId,
      headers: init.headers,
    })
    if (init.body) headers.set('content-type', 'application/json')
    const response = await transport(`${input.baseUrl}${path}`, { ...init, headers })
    const body = (await response.json()) as T & { error?: string }
    if (!response.ok)
      throw new ConfigValueRecordClientError(
        response.status,
        body.error ?? `config value route returned HTTP ${response.status}`,
      )
    return body
  }
  return {
    ...reader,
    put(value: ConfigValueWrite, destination: ConfigValueDestination) {
      return request<ConfigValue>('/v1/config/value', {
        ...destination,
        method: 'PUT',
        body: JSON.stringify(value),
      })
    },
    delete(
      address: ConfigValueAddress & { expectedRowVersion: number },
      destination: ConfigValueDestination,
    ) {
      return request<{ deleted: true }>('/v1/config/value', {
        ...destination,
        method: 'DELETE',
        body: JSON.stringify(address),
      })
    },
  }
}

export type ConfigValueRecordClient = ConfigValueRecordReadClient &
  Pick<ReturnType<typeof createConfigValueRecordClient>, 'put' | 'delete'>
