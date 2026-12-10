// concern: config-store-record-client
/** The only client surface for config_value record routes. */

import type { ConfigScope } from '../../../shared/config-client.ts'
import type { ConfigType } from '../../../shared/config-store.ts'
import { CONFIG_VALUES_PAGE_LIMIT } from '../../../shared/record-paging-contract.ts'
import { recordRequestHeaders } from '../../../shared/record-request-headers.ts'

export type ConfigValue = {
  id: string
  path: string
  variable: string
  type: ConfigType
  mode: string
  environment: string
  scope: ConfigScope
  projectId: string | null
  reachSpaceIds: string[] | null
  plainValue?: string
  envelope?: string
  dekId: string | null
  hint: string | null
  rowVersion: number
  updatedAt: string
}

export type ConfigValueAddress = Pick<
  ConfigValue,
  'path' | 'mode' | 'environment' | 'scope' | 'projectId'
>
export type ConfigValueWrite = ConfigValueAddress &
  Pick<ConfigValue, 'variable' | 'type'> & {
    reachSpaceIds?: string[] | null
    plainValue?: string | null
    envelope?: string | null
    dekId?: string | null
    hint?: string | null
    expectedRowVersion: number | null
  }
export type ConfigValueDestination = { destinationSpaceId: string }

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
  const request = async <T>(path: string, init: RequestInit & { destinationSpaceId: string }) => {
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
  const query = (values: Record<string, string | null | undefined>) => {
    const search = new URLSearchParams()
    for (const [key, value] of Object.entries(values)) if (value != null) search.set(key, value)
    return `?${search}`
  }
  return {
    async list(
      filters: { projectId?: string | null; path?: string; mode?: string; environment?: string },
      destination: ConfigValueDestination,
    ) {
      const items: ConfigValue[] = []
      let after: string | null = null
      do {
        const page: { items: ConfigValue[]; nextCursor: string | null } = await request<{
          items: ConfigValue[]
          nextCursor: string | null
        }>(
          `/v1/config/values${query({ ...filters, projectId: filters.projectId === null ? '' : filters.projectId, limit: String(CONFIG_VALUES_PAGE_LIMIT), after })}`,
          destination,
        )
        items.push(...page.items)
        after = page.nextCursor
      } while (after)
      return items
    },
    get(address: ConfigValueAddress, destination: ConfigValueDestination) {
      return request<ConfigValue>(
        `/v1/config/value${query({ ...address, projectId: address.projectId ?? '' })}`,
        destination,
      )
    },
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

export type ConfigValueRecordClient = ReturnType<typeof createConfigValueRecordClient>
