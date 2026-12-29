import { hostedApiFetch } from './bounded-fetch.ts'
import { BoundExceededError } from './call-budgets.ts'
import {
  clearConfigReadMemo,
  isMemoizedConfigRead,
  memoizedConfigRead,
} from './config-read-memo.ts'
import type {
  CredentialEnvironment,
  CredentialMetadataFields,
  CredentialMode,
  CredentialPreference,
} from './credential.ts'
import { scheduleHostedCallObservation } from './hosted-call-observation.ts'
import { jsonBody } from './http-json.ts'
import { resolveRecordApiUrl } from './record-api-url.ts'
import { tracedRecordFetch } from './record-call-trace.ts'
import type { MachineCredentialWire } from './record-machine-credential.ts'
import { readRecordMachineKey } from './record-machine-key.ts'
import {
  CONFIG_SECRETS_PAGE_LIMIT,
  MACHINE_TRUST_LOG_PAGE_LIMIT,
} from './record-paging-contract.ts'
import { RECORD_DOCTOR_REMEDY, RECORD_SIGN_IN_REMEDY } from './record-remedies.ts'
import { recordRequestHeaders } from './record-request-headers.ts'
import { RECORD_WHOAMI_ROUTE } from './record-routes.ts'
import { readRecordSessionToken, sendWithStoredRecordSessionToken } from './record-session.ts'

const CURRENT_DATA_KEY_PATH = '/v1/config/data-keys/current'

export type ConfigClientErrorReason = 'not-configured' | 'unreachable' | 'response'

function configClientErrorMessage(
  reason: ConfigClientErrorReason,
  route: string,
  status?: number,
  details?: { url?: string; contentType?: string; error?: string; remedy?: string },
): string {
  const refusal = [details?.error, details?.remedy].filter(Boolean).join('; ')
  if (reason === 'not-configured')
    return `hosted config is not configured; ${RECORD_SIGN_IN_REMEDY}`
  if (reason === 'unreachable')
    return `hosted config route ${route} is unreachable${refusal ? `: ${refusal}` : ''}`
  if (status === 401)
    return `hosted config route ${route} returned HTTP 401; ${RECORD_SIGN_IN_REMEDY}`
  if (details?.url && details.contentType) {
    if (status !== undefined && (status < 200 || status >= 300))
      return `hosted config route ${route} returned HTTP ${status} (content type ${details.contentType}); ${RECORD_DOCTOR_REMEDY}`
    return `hosted config refused the response from ${details.url} (status ${status}, content type ${details.contentType}): expected JSON`
  }
  return `hosted config route ${route} returned HTTP ${status}${refusal ? `: ${refusal}` : ''}`
}

export class ConfigClientError extends Error {
  readonly reason: ConfigClientErrorReason
  readonly route: string
  readonly status?: number
  readonly error?: string
  readonly remedy?: string
  constructor(
    reason: ConfigClientErrorReason,
    route: string,
    status?: number,
    details?: { url?: string; contentType?: string; error?: string; remedy?: string },
  ) {
    super(configClientErrorMessage(reason, route, status, details))
    this.name = 'ConfigClientError'
    this.reason = reason
    this.route = route
    this.status = status
    this.error = details?.error
    this.remedy = details?.remedy
  }
}

async function configResponseBody<T>(response: Response, route: string, url: string): Promise<T> {
  if (response.status === 401) throw new ConfigClientError('response', route, response.status)
  const body = await jsonBody(response, url)
  if (!body.ok)
    throw new ConfigClientError('response', route, response.status, {
      url: body.url,
      contentType: body.contentType,
    })
  if (!response.ok) {
    const refusal =
      body.value && typeof body.value === 'object' && !Array.isArray(body.value)
        ? (body.value as Record<string, unknown>)
        : {}
    throw new ConfigClientError('response', route, response.status, {
      error: typeof refusal.error === 'string' ? refusal.error : undefined,
      remedy: typeof refusal.remedy === 'string' ? refusal.remedy : undefined,
    })
  }
  return body.value as T
}

export type ConfigScope = 'user' | 'space'
export type ConfigDestination = { destinationSpaceId?: string; projectId?: string | null }
export type ConfigWriteDestination = ConfigDestination & { destinationSpaceId: string }
export type ConfigEntry = {
  key: string
  environment: string
  scope: ConfigScope
  value: string
  rowVersion: number
  updatedAt: string
}
export type ConfigSecret = {
  id?: string
  key: string
  environment: string
  scope: ConfigScope
  projectId?: string | null
  provider?: CredentialMetadataFields['provider'] | null
  name?: CredentialMetadataFields['name']
  type?: CredentialMetadataFields['type'] | null
  hint?: CredentialMetadataFields['hint'] | null
  mode?: CredentialMode | null
  reachSpaceIds?: string[] | null
  dekId: string
  rowVersion: number
  updatedAt: string
  envelope?: string
}
type DataKeyWrap = {
  recipientKeyId: string
  senderKeyId: string
  enc: string
  ciphertext: string
}
export type DataKey = {
  id: string
  version: number
  createdAt: string
  retiredAt: string | null
  wraps: DataKeyWrap[]
}
type WireMachineKey = {
  keyId: string
  publicKey: string
  signingPublicKey?: string | null
  label: string
  createdAt: string
  revokedAt: string | null
  userId: string | null
}
export type MachineKey = Omit<WireMachineKey, 'signingPublicKey'> & {
  signingPublicKey: Uint8Array | null
}
const machineKey = (value: WireMachineKey): MachineKey => ({
  ...value,
  signingPublicKey:
    value.signingPublicKey == null
      ? null
      : new Uint8Array(Buffer.from(value.signingPublicKey, 'base64url')),
})
type ConfigIdentity = {
  user: { id: string }
  activeSpaceId: string | null
  personalSpaceId: string | null
  memberships: Array<{ space_id: string; slug: string; permission: string }>
  machine?: string
  capabilities?: { machineCredentialSpace?: boolean }
}

export type ConfigClient = ReturnType<typeof createConfigClient>
type Transport = (
  input: Parameters<typeof fetch>[0],
  init?: Parameters<typeof fetch>[1],
) => ReturnType<typeof fetch>
type ConfigRequestInit = RequestInit & ConfigDestination
type Request = <T>(route: string, init?: ConfigRequestInit) => Promise<T>
export type ConfigCallObservation = {
  route: string
  observedAt: string
  latencyMs: number
  status: number | null
  error: unknown | null
}
export type ConfigCallOutcomeRecorder = (observation: ConfigCallObservation) => void | Promise<void>

async function readPagedTrustLog(
  request: Request,
  destination: ConfigDestination,
): Promise<Uint8Array[]> {
  const entries: Uint8Array[] = []
  let after: number | null = null
  do {
    const search = new URLSearchParams({ limit: String(MACHINE_TRUST_LOG_PAGE_LIMIT) })
    if (after !== null) search.set('after', String(after))
    const page = await request<{ entries: string[]; nextCursor: number | null }>(
      `/v1/config/trust-log?${search.toString()}`,
      destination,
    )
    entries.push(...page.entries.map((entry) => new Uint8Array(Buffer.from(entry, 'base64url'))))
    after = page.nextCursor ?? null
  } while (after !== null)
  return entries
}

async function listPagedSecrets(
  request: Request,
  query: Query,
  environment: string | null,
  destination: ConfigDestination,
  filters: { provider?: string; name?: string | null },
): Promise<ConfigSecret[]> {
  const items: ConfigSecret[] = []
  let after: string | null = null
  do {
    const params: Record<string, string> = { limit: String(CONFIG_SECRETS_PAGE_LIMIT) }
    if (environment !== null) params.environment = environment
    if (filters.provider) params.provider = filters.provider
    if (filters.name !== undefined) params.name = filters.name ?? ''
    if (after) params.after = after
    const page = await request<{ items: ConfigSecret[]; nextCursor?: string | null }>(
      `/v1/config/secrets${query(params)}`,
      destination,
    )
    items.push(...page.items)
    after = page.nextCursor ?? null
  } while (after)
  return items.sort((left, right) =>
    `${left.key}\0${left.environment}\0${left.scope}`.localeCompare(
      `${right.key}\0${right.environment}\0${right.scope}`,
    ),
  )
}

function configAuthorizationClient(request: Request) {
  return {
    allocateMachineJoinNameplate: (destination: ConfigDestination = {}) =>
      request<{ nameplate: string; expiresAt: string }>('/v1/config/join/nameplates', {
        ...destination,
        method: 'POST',
        body: JSON.stringify({}),
      }),
    postMachineJoinMessage: (
      nameplate: string,
      side: string,
      phase: string,
      body: Uint8Array,
      destination: ConfigDestination = {},
    ) =>
      request<{ stored: true }>(
        `/v1/config/join/nameplates/${encodeURIComponent(nameplate)}/messages`,
        {
          ...destination,
          method: 'POST',
          body: JSON.stringify({ side, phase, body: Buffer.from(body).toString('base64url') }),
        },
      ),
    readMachineJoinMessages: (
      nameplate: string,
      side: string,
      destination: ConfigDestination = {},
    ) =>
      request<{
        expiresAt: string
        messages: Array<{ side: string; phase: string; body: string }>
      }>(
        `/v1/config/join/nameplates/${encodeURIComponent(nameplate)}/messages?${new URLSearchParams({ side })}`,
        destination,
      ).then((mailbox) => ({
        expiresAt: mailbox.expiresAt,
        messages: mailbox.messages.map((message) => ({
          ...message,
          body: new Uint8Array(Buffer.from(message.body, 'base64url')),
        })),
      })),
    failMachineJoinNameplate: (
      nameplate: string,
      side: string,
      destination: ConfigDestination = {},
    ) =>
      request<{ failed: true }>(
        `/v1/config/join/nameplates/${encodeURIComponent(nameplate)}/failure`,
        {
          ...destination,
          method: 'POST',
          body: JSON.stringify({ side }),
        },
      ),
    readTrustLog: (destination: ConfigDestination = {}) => readPagedTrustLog(request, destination),
    appendTrustLogEntry: (
      expectedHead: Uint8Array | null,
      entry: Uint8Array,
      destination: ConfigDestination = {},
    ) =>
      request<{ hash: string }>('/v1/config/trust-log', {
        ...destination,
        method: 'POST',
        body: JSON.stringify({
          expectedHead:
            expectedHead === null ? null : Buffer.from(expectedHead).toString('base64url'),
          entry: Buffer.from(entry).toString('base64url'),
        }),
      }).then((result) => new Uint8Array(Buffer.from(result.hash, 'base64url'))),
    createMachineKeyClaimChallenge: (keyId: string, destination: ConfigDestination = {}) =>
      request<{ challengeId: string; enc: string; ciphertext: string; senderPublicKey: string }>(
        `/v1/config/machine-keys/${keyId}/claim-challenge`,
        { ...destination, method: 'POST' },
      ),
    claimMachineKey: (
      keyId: string,
      challengeId: string,
      nonce: string,
      destination: ConfigDestination = {},
    ) =>
      request<{ claimed: true }>(`/v1/config/machine-keys/${keyId}/claim`, {
        ...destination,
        method: 'POST',
        body: JSON.stringify({ challengeId, nonce }),
      }),
    revokeMachineKey: (keyId: string, destination: ConfigDestination = {}) =>
      request<{ revoked: true }>(`/v1/config/machine-keys/${keyId}/revoke`, {
        ...destination,
        method: 'POST',
      }),
  }
}

type Query = (values: Record<string, string>) => string

function configValueClient(request: Request, query: Query) {
  return {
    listEntries: (environment = 'default', destination: ConfigDestination = {}) =>
      request<{ items: ConfigEntry[] }>(
        `/v1/config/entries${query({ environment })}`,
        destination,
      ).then((x) => x.items),
    getEntry: (
      key: string,
      scope: ConfigScope,
      environment = 'default',
      destination: ConfigDestination = {},
    ) =>
      request<ConfigEntry>(
        `/v1/config/entries/${encodeURIComponent(key)}${query({ scope, environment })}`,
        destination,
      ),
    putEntry: (
      key: string,
      input: {
        scope: ConfigScope
        environment: string
        value: string
        expectedRowVersion: number | null
      },
      destination: ConfigWriteDestination,
    ) =>
      request<ConfigEntry>(`/v1/config/entries/${encodeURIComponent(key)}`, {
        ...destination,
        method: 'PUT',
        body: JSON.stringify(input),
      }),
    deleteEntry: (
      key: string,
      input: { scope: ConfigScope; environment: string; expectedRowVersion: number },
      destination: ConfigWriteDestination,
    ) =>
      request<{ deleted: true }>(`/v1/config/entries/${encodeURIComponent(key)}`, {
        ...destination,
        method: 'DELETE',
        body: JSON.stringify(input),
      }),
    listSecrets: (
      environment: string | null = 'default',
      destination: ConfigDestination = {},
      filters: { provider?: string; name?: string | null } = {},
    ) => listPagedSecrets(request, query, environment, destination, filters),
    getSecret: (
      key: string,
      scope: ConfigScope,
      environment = 'default',
      destination: ConfigDestination = {},
    ) =>
      request<ConfigSecret & { envelope: string }>(
        `/v1/config/secrets/${encodeURIComponent(key)}${query({ scope, environment, ...(destination.projectId ? { projectId: destination.projectId } : {}) })}`,
        destination,
      ),
    putSecret: (
      key: string,
      input: {
        scope: ConfigScope
        environment: CredentialEnvironment | string
        mode?: CredentialMode | null
        dekId: string
        envelope: string
        expectedRowId?: string
        expectedRowVersion: number | null
        projectId?: string | null
        provider?: CredentialMetadataFields['provider'] | null
        name?: CredentialMetadataFields['name']
        type?: CredentialMetadataFields['type'] | null
        hint?: CredentialMetadataFields['hint'] | null
        reachSpaceIds?: string[] | null
      },
      destination: ConfigWriteDestination,
    ) =>
      request<ConfigSecret>(`/v1/config/secrets/${encodeURIComponent(key)}`, {
        ...destination,
        method: 'PUT',
        body: JSON.stringify(input),
      }),
  }
}

function configSecretDeleteClient(request: Request) {
  return {
    deleteSecret: (
      key: string,
      input: {
        scope: ConfigScope
        environment: string
        expectedRowVersion: number
      },
      destination: ConfigWriteDestination,
    ) =>
      request<{ deleted: true }>(
        `/v1/config/secrets/${encodeURIComponent(key)}${destination.projectId ? `?projectId=${encodeURIComponent(destination.projectId)}` : ''}`,
        {
          ...destination,
          method: 'DELETE',
          body: JSON.stringify({
            scope: input.scope,
            environment: input.environment,
            expectedRowVersion: input.expectedRowVersion,
          }),
        },
      ),
  }
}

function credentialPreferenceClient(request: Request, query: Query) {
  return {
    listCredentialPreferences: (destination: ConfigDestination = {}) =>
      request<{ items: CredentialPreference[] }>(
        '/v1/config/credential-preferences',
        destination,
      ).then((x) => x.items),
    readCredentialPreferences: (
      input: Pick<
        CredentialPreference,
        'projectId' | 'provider' | 'name' | 'type' | 'mode' | 'environment'
      >,
      destination: ConfigDestination = {},
    ) =>
      request<{ items: CredentialPreference[] }>(
        `/v1/config/credential-preferences${query({
          projectId: input.projectId ?? '',
          provider: input.provider,
          name: input.name ?? '',
          type: input.type,
          mode: input.mode,
          environment: input.environment,
        })}`,
        destination,
      ).then((x) => x.items),
    putCredentialPreference: (
      input: Omit<CredentialPreference, 'updatedAt'>,
      destination: ConfigWriteDestination,
    ) =>
      request<CredentialPreference>('/v1/config/credential-preferences', {
        ...destination,
        method: 'PUT',
        body: JSON.stringify(input),
      }),
    deleteCredentialPreference: (
      input: Pick<
        CredentialPreference,
        'projectId' | 'provider' | 'name' | 'type' | 'mode' | 'environment'
      >,
      destination: ConfigWriteDestination,
    ) =>
      request<{ deleted: true }>('/v1/config/credential-preferences', {
        ...destination,
        method: 'DELETE',
        body: JSON.stringify(input),
      }),
  }
}

function configKeyClient(request: Request, query: Query) {
  return {
    currentDataKey: (recipientKeyId: string, destination: ConfigDestination = {}) =>
      request<DataKey>(`${CURRENT_DATA_KEY_PATH}${query({ recipientKeyId })}`, destination),
    listDataKeys: (destination: ConfigDestination = {}) =>
      request<{ items: DataKey[] }>('/v1/config/data-keys', destination).then((x) => x.items),
    getDataKey: (dekId: string, recipientKeyId: string, destination: ConfigDestination = {}) =>
      request<DataKey>(
        `/v1/config/data-keys/${encodeURIComponent(dekId)}${query({ recipientKeyId })}`,
        destination,
      ),
    createDataKey: (
      input: { dekId: string; version: number; wraps: DataKeyWrap[] },
      destination: ConfigWriteDestination,
    ) =>
      request<{ id: string; version: number }>('/v1/config/data-keys', {
        ...destination,
        method: 'POST',
        body: JSON.stringify(input),
      }),
    addWraps: (dekId: string, wraps: DataKeyWrap[], destination: ConfigDestination = {}) =>
      request<{ added: number }>(`/v1/config/data-keys/${encodeURIComponent(dekId)}/wraps`, {
        ...destination,
        method: 'POST',
        body: JSON.stringify({ wraps }),
      }),
    retireDataKey: (dekId: string, destination: ConfigDestination = {}) =>
      request<{ retired: boolean; waiting?: number }>(
        `/v1/config/data-keys/${encodeURIComponent(dekId)}/retire`,
        {
          ...destination,
          method: 'POST',
        },
      ),
    listMachineKeys: (destination: ConfigDestination = {}) =>
      request<{ items: WireMachineKey[] }>('/v1/config/machine-keys', destination).then((x) =>
        x.items.map(machineKey),
      ),
    registerMachineKey: (
      keyId: string,
      publicKey: string,
      label: string,
      destination: ConfigDestination = {},
      signingPublicKey?: string,
    ) =>
      request<WireMachineKey>(`/v1/config/machine-keys/${keyId}`, {
        ...destination,
        method: 'PUT',
        body: JSON.stringify({ publicKey, signingPublicKey, label }),
      }).then(machineKey),
    mintMachineCredential: (machineId: string, spaceId: string) =>
      request<{ id: string; name: string; start: string | null; key: string }>(
        '/v1/config/machine-credentials',
        { method: 'POST', body: JSON.stringify({ machineId, spaceId }) },
      ),
    listMachineCredentials: (destination: ConfigDestination = {}) =>
      request<{ credentials: MachineCredentialWire[] }>(
        '/v1/config/machine-credentials',
        destination,
      ).then((value) => value.credentials),
    deleteMachineCredential: (machineId: string, destination: ConfigDestination = {}) =>
      request<{ deleted: boolean }>(
        `/v1/config/machine-credentials/${encodeURIComponent(machineId)}`,
        { ...destination, method: 'DELETE' },
      ),
  }
}

function createConfigClient(
  baseUrl: string,
  token: string | null,
  transport: Transport,
  signal?: AbortSignal,
  recorder?: ConfigCallOutcomeRecorder,
  storedToken = false,
  forcedMachineKey: string | null = null,
) {
  const request = async <T>(route: string, init: ConfigRequestInit = {}): Promise<T> => {
    const requestToken = forcedMachineKey ? null : storedToken ? readRecordSessionToken() : token
    const machineKey =
      forcedMachineKey ?? (storedToken && !requestToken ? readRecordMachineKey() : null)
    const requestCredential = requestToken ?? machineKey
    if (!requestCredential) throw new ConfigClientError('not-configured', route)
    const send = async (bearer: string | null, apiKey: string | null) => {
      if (!bearer && !apiKey) throw new ConfigClientError('not-configured', route)
      const headers = recordRequestHeaders({
        ...(bearer ? { bearerToken: bearer } : {}),
        ...(apiKey ? { apiKey } : {}),
        destinationSpaceId: init.destinationSpaceId,
        headers: init.headers,
      })
      if (init.body) headers.set('content-type', 'application/json')
      const startedAt = performance.now()
      try {
        const response = await tracedRecordFetch(
          `${baseUrl}${route}`,
          {
            ...init,
            headers,
            signal: init.signal ?? signal,
          },
          transport as typeof fetch,
        )
        scheduleHostedCallObservation(recorder, {
          route,
          observedAt: new Date().toISOString(),
          latencyMs: performance.now() - startedAt,
          status: response.status,
          error: null,
        })
        return response
      } catch (error) {
        scheduleHostedCallObservation(recorder, {
          route,
          observedAt: new Date().toISOString(),
          latencyMs: performance.now() - startedAt,
          status: null,
          error,
        })
        if (signal?.aborted) throw signal.reason
        throw new ConfigClientError(
          'unreachable',
          route,
          undefined,
          error instanceof BoundExceededError ? { error: error.message } : undefined,
        )
      }
    }
    const load = async () => {
      const response = storedToken
        ? requestToken
          ? await sendWithStoredRecordSessionToken((bearer) => send(bearer, null), {
              signal: init.signal ?? signal,
            })
          : await send(null, machineKey)
        : forcedMachineKey
          ? await send(null, forcedMachineKey)
          : await send(token, null)
      return configResponseBody<T>(response, route, `${baseUrl}${route}`)
    }
    const method = init.method?.toUpperCase() ?? 'GET'
    if (method !== 'GET') {
      clearConfigReadMemo(transport, baseUrl, requestCredential)
      return load().finally(() => clearConfigReadMemo(transport, baseUrl, requestCredential))
    }
    if (isMemoizedConfigRead(route))
      return memoizedConfigRead(
        transport,
        baseUrl,
        requestCredential,
        route,
        init.destinationSpaceId,
        init.projectId,
        load,
      )
    return load()
  }
  const query = (values: Record<string, string>) => `?${new URLSearchParams(values)}`
  return {
    ...configAuthorizationClient(request),
    ...configValueClient(request, query),
    ...configSecretDeleteClient(request),
    ...credentialPreferenceClient(request, query),
    ...configKeyClient(request, query),
    whoami: () => request<ConfigIdentity>(RECORD_WHOAMI_ROUTE),
  }
}

export function machineConfigClient(
  env: Record<string, string | undefined> = process.env,
  transport: Transport = hostedApiFetch,
): ConfigClient {
  const key = readRecordMachineKey(env)
  if (!key) throw new ConfigClientError('not-configured', '/v1/config')
  return createConfigClient(
    resolveRecordApiUrl(env).replace(/\/$/, ''),
    null,
    transport,
    undefined,
    undefined,
    false,
    key,
  )
}

export function configClient(
  env: Record<string, string | undefined> = process.env,
  transport: Transport = hostedApiFetch,
  token?: string | null,
  signal?: AbortSignal,
  recorder?: ConfigCallOutcomeRecorder,
): ConfigClient {
  const url = resolveRecordApiUrl(env)
  const storedToken = token === undefined
  const resolvedToken = storedToken ? readRecordSessionToken() : token
  if (!resolvedToken && (!storedToken || !readRecordMachineKey()))
    throw new ConfigClientError('not-configured', '/v1/config')
  return createConfigClient(
    url.replace(/\/$/, ''),
    resolvedToken,
    transport,
    signal,
    recorder,
    storedToken,
  )
}
