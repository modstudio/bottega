// concern: machine-sleep-hetzner-client
/** Bounded Hetzner Cloud and instance-metadata adapter for machine sleep and wake. */

import { z } from 'zod'
import { boundedFetch } from '../../../shared/bounded-fetch.ts'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { accountValueSetArgv } from '../../../shared/credential-resolution.ts'
import { refusal, renderRefusal } from '../../../shared/refusal.ts'
import {
  type OptionalConfigResolution,
  runtimeOptionalConfigValue,
} from '../config-store/runtime.ts'

const HETZNER_API_ORIGIN = 'https://api.hetzner.cloud/v1'
const HETZNER_METADATA_INSTANCE_ID = 'http://169.254.169.254/hetzner/v1/metadata/instance-id'
const HETZNER_TOKEN_PATH = 'hetzner/token'
type OptionalCredentialResolver = (path: string) => Promise<OptionalConfigResolution>

const labelsSchema = z.record(z.string(), z.string())
const actionSchema = z.object({
  id: z.number(),
  status: z.enum(['running', 'success', 'error']),
  error: z.object({ code: z.string(), message: z.string() }).nullable().optional(),
})
const serverSchema = z.object({
  id: z.number(),
  name: z.string(),
  status: z.string(),
  labels: labelsSchema,
  server_type: z.object({ name: z.string() }),
  location: z.object({ name: z.string() }),
  public_net: z.object({
    ipv4: z.object({ id: z.number() }).nullable(),
    ipv6: z.object({ id: z.number() }).nullable(),
  }),
})
const imageSchema = z.object({
  id: z.number(),
  status: z.string(),
  created: z.string(),
  labels: labelsSchema,
})
const primaryIpSchema = z.object({
  id: z.number(),
  type: z.enum(['ipv4', 'ipv6']),
  ip: z.string(),
  labels: labelsSchema,
})
const sshKeySchema = z.object({ id: z.number() })

type HetznerAction = z.infer<typeof actionSchema>
export type HetznerServer = z.infer<typeof serverSchema>
export type HetznerImage = z.infer<typeof imageSchema>
export type HetznerPrimaryIp = z.infer<typeof primaryIpSchema>

type CreateServerInput = {
  name: string
  serverType: string
  location: string
  imageId: number
  ipv4Id: number
  ipv6Id: number
  sshKeyIds: number[]
  labels?: Record<string, string>
  userData?: string
}

export type HetznerClient = {
  updateServerLabels(serverId: number, labels: Record<string, string>): Promise<void>
  updateImageLabels(imageId: number, labels: Record<string, string>): Promise<void>
  getPrimaryIp(primaryIpId: number): Promise<HetznerPrimaryIp>
  getServer(serverId: number): Promise<HetznerServer>
  getServersByLabel(labelSelector: string): Promise<HetznerServer[]>
  powerOnServer(serverId: number): Promise<HetznerAction>
  createImage(
    serverId: number,
    input: { description: string; labels: Record<string, string> },
  ): Promise<{ action: HetznerAction; image: HetznerImage }>
  getAction(actionId: number): Promise<HetznerAction>
  getImage(imageId: number): Promise<HetznerImage>
  listImagesByLabel(labelSelector: string): Promise<HetznerImage[]>
  listPrimaryIpsByLabel(labelSelector: string): Promise<HetznerPrimaryIp[]>
  listSshKeyIds(): Promise<number[]>
  deleteImage(imageId: number): Promise<void>
  updatePrimaryIp(
    primaryIpId: number,
    input: { autoDelete?: boolean; labels: Record<string, string> },
  ): Promise<void>
  createServer(input: CreateServerInput): Promise<{ server: HetznerServer; action: HetznerAction }>
  deleteServer(serverId: number): Promise<void>
  readOwnServerId(): Promise<number>
}

type HetznerClientOptions = {
  resolveCredential?: OptionalCredentialResolver
  fetch?: typeof fetch
  apiOrigin?: string
  metadataInstanceIdUrl?: string
}

function rateLimitRefusal(response: Response): Error {
  const reset = response.headers.get('ratelimit-reset') ?? 'the provider reset time'
  const remaining = response.headers.get('ratelimit-remaining')
  const limit = response.headers.get('ratelimit-limit')
  const allowance = remaining && limit ? ` (${remaining} of ${limit} requests remain)` : ''
  return new Error(
    renderRefusal(
      refusal('hetzner.rate-limit', `Hetzner API rate limit reached${allowance}`, {
        kind: 'edit',
        text: `retry after ${reset}`,
      }),
    ),
  )
}

export class HetznerApiError extends Error {
  readonly code: string | undefined

  constructor(message: string, code: string | undefined) {
    super(message)
    this.code = code
  }
}

const errorCodeSchema = z.object({ error: z.object({ code: z.string() }) })

function providerErrorCode(detail: string): string | undefined {
  try {
    return errorCodeSchema.safeParse(JSON.parse(detail)).data?.error.code
  } catch {
    return undefined
  }
}

async function responseError(response: Response): Promise<Error> {
  if (response.status === 429) return rateLimitRefusal(response)
  const detail = await response.text()
  const suffix = detail.trim() ? `: ${detail.trim()}` : ''
  return new HetznerApiError(
    renderRefusal(
      refusal('hetzner.api-response', `Hetzner API answered ${response.status}${suffix}`, {
        kind: 'edit',
        text: `check the Hetzner project and credential, then retry the ${PLATFORM_SLUG} command`,
      }),
    ),
    providerErrorCode(detail),
  )
}

function parseBody<T>(schema: z.ZodType<T>, value: unknown, endpoint: string): T {
  const parsed = schema.safeParse(value)
  if (parsed.success) return parsed.data
  const issue = parsed.error.issues[0]
  const issuePath = issue?.path.length ? issue.path.join('.') : '(root)'
  const issueDetail = issue ? `${issuePath}: ${issue.message}` : 'unknown validation issue'
  throw new Error(
    renderRefusal(
      refusal(
        'hetzner.api-shape',
        `Hetzner API response from ${endpoint} did not match its declared shape (${issueDetail})`,
        {
          kind: 'edit',
          text: `check the Hetzner API version and retry the ${PLATFORM_SLUG} command`,
        },
      ),
    ),
  )
}

type HetznerRequest = {
  (path: string, schema: undefined, init?: RequestInit): Promise<void>
  <T>(path: string, schema: z.ZodType<T>, init?: RequestInit): Promise<T>
}

/** Resolve the account token once and return the bounded provider client. */
export async function createHetznerClient(
  options: HetznerClientOptions = {},
): Promise<HetznerClient> {
  const resolveCredential = options.resolveCredential ?? runtimeOptionalConfigValue
  const credential = await resolveCredential(HETZNER_TOKEN_PATH)
  if (credential.state === 'absent')
    throw new Error(
      renderRefusal(
        refusal(
          'hetzner.token-missing',
          'credential hetzner/token does not resolve on this machine',
          {
            kind: 'command',
            argv: accountValueSetArgv('hetzner/token'),
          },
        ),
      ),
    )
  const token = credential.value

  const transport = options.fetch ?? boundedFetch('hetzner-api')
  const apiOrigin = options.apiOrigin ?? HETZNER_API_ORIGIN
  const metadataInstanceIdUrl = options.metadataInstanceIdUrl ?? HETZNER_METADATA_INSTANCE_ID

  async function request(path: string, schema: undefined, init?: RequestInit): Promise<void>
  async function request<T>(path: string, schema: z.ZodType<T>, init?: RequestInit): Promise<T>
  async function request<T>(
    path: string,
    schema: z.ZodType<T> | undefined,
    init: RequestInit = {},
  ): Promise<T | void> {
    const response = await transport(`${apiOrigin}${path}`, {
      ...init,
      headers: {
        authorization: `Bearer ${token}`,
        ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
        ...init.headers,
      },
    })
    if (!response.ok) throw await responseError(response)
    if (schema === undefined) return
    return parseBody(schema, await response.json(), path)
  }

  return clientMethods(request, transport, metadataInstanceIdUrl)
}

function clientMethods(
  request: HetznerRequest,
  transport: typeof fetch,
  metadataInstanceIdUrl: string,
): HetznerClient {
  return {
    async getServer(serverId) {
      return (await request(`/servers/${serverId}`, z.object({ server: serverSchema }))).server
    },
    async powerOnServer(serverId) {
      return (
        await request(`/servers/${serverId}/actions/poweron`, z.object({ action: actionSchema }), {
          method: 'POST',
        })
      ).action
    },
    async createImage(serverId, input) {
      return request(
        `/servers/${serverId}/actions/create_image`,
        z.object({ action: actionSchema, image: imageSchema }),
        {
          method: 'POST',
          body: JSON.stringify({ type: 'snapshot', ...input }),
        },
      )
    },
    async getAction(actionId) {
      return (await request(`/actions/${actionId}`, z.object({ action: actionSchema }))).action
    },
    async getImage(imageId) {
      return (await request(`/images/${imageId}`, z.object({ image: imageSchema }))).image
    },
    ...inventoryClientMethods(request),
    ...labelClientMethods(request),
    deleteImage(imageId) {
      return request(`/images/${imageId}`, undefined, { method: 'DELETE' })
    },
    async updatePrimaryIp(primaryIpId, input) {
      await request(`/primary_ips/${primaryIpId}`, z.object({ primary_ip: z.unknown() }), {
        method: 'PUT',
        body: JSON.stringify({ auto_delete: input.autoDelete, labels: input.labels }),
      })
    },
    async createServer(input) {
      return request(`/servers`, z.object({ server: serverSchema, action: actionSchema }), {
        method: 'POST',
        body: JSON.stringify({
          name: input.name,
          server_type: input.serverType,
          location: input.location,
          image: input.imageId,
          ssh_keys: input.sshKeyIds,
          labels: input.labels,
          user_data: input.userData,
          public_net: { ipv4: input.ipv4Id, ipv6: input.ipv6Id },
        }),
      })
    },
    deleteServer(serverId) {
      return request(`/servers/${serverId}`, undefined, { method: 'DELETE' })
    },
    async readOwnServerId() {
      const response = await transport(metadataInstanceIdUrl)
      if (!response.ok)
        throw new Error(
          renderRefusal(
            refusal(
              'hetzner.metadata-response',
              `Hetzner metadata service answered ${response.status}`,
              {
                kind: 'edit',
                text: 'run this command on the Hetzner server and retry',
              },
            ),
          ),
        )
      const value = (await response.text()).trim()
      if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value)))
        throw new Error(
          renderRefusal(
            refusal(
              'hetzner.metadata-shape',
              'Hetzner metadata instance-id was not a positive integer',
              {
                kind: 'edit',
                text: 'run this command on the Hetzner server and retry',
              },
            ),
          ),
        )
      return Number(value)
    },
  }
}

const listMetadataSchema = z
  .object({ pagination: z.object({ next_page: z.number().int().positive().nullable() }) })
  .optional()

type ListMetadata = z.infer<typeof listMetadataSchema>

async function readLabelPages<T>(
  query: URLSearchParams,
  readPage: (query: URLSearchParams) => Promise<{ items: T[]; meta?: ListMetadata }>,
): Promise<T[]> {
  const resources: T[] = []
  let page = 1
  while (true) {
    const { items, meta } = await readPage(query)
    resources.push(...items)
    const nextPage = meta?.pagination.next_page
    if (!nextPage) return resources
    if (nextPage <= page)
      throw new Error(
        `Hetzner label pagination repeated page ${page}; retry after checking the API response`,
      )
    page = nextPage
    query.set('page', String(page))
  }
}

function inventoryClientMethods(
  request: HetznerRequest,
): Pick<
  HetznerClient,
  'getServersByLabel' | 'listImagesByLabel' | 'listPrimaryIpsByLabel' | 'listSshKeyIds'
> {
  return {
    getServersByLabel(labelSelector) {
      return readLabelPages(
        new URLSearchParams({ label_selector: labelSelector }),
        async (query) => {
          const { servers, meta } = await request(
            `/servers?${query}`,
            z.object({ servers: z.array(serverSchema), meta: listMetadataSchema }),
          )
          return { items: servers, meta }
        },
      )
    },
    listImagesByLabel(labelSelector) {
      return readLabelPages(
        new URLSearchParams({ label_selector: labelSelector, type: 'snapshot' }),
        async (query) => {
          const { images, meta } = await request(
            `/images?${query}`,
            z.object({ images: z.array(imageSchema), meta: listMetadataSchema }),
          )
          return { items: images, meta }
        },
      )
    },
    listPrimaryIpsByLabel(labelSelector) {
      return readLabelPages(
        new URLSearchParams({ label_selector: labelSelector }),
        async (query) => {
          const { primary_ips, meta } = await request(
            `/primary_ips?${query}`,
            z.object({ primary_ips: z.array(primaryIpSchema), meta: listMetadataSchema }),
          )
          return { items: primary_ips, meta }
        },
      )
    },
    async listSshKeyIds() {
      return (
        await request('/ssh_keys', z.object({ ssh_keys: z.array(sshKeySchema) }))
      ).ssh_keys.map(({ id }) => id)
    },
  }
}

function labelClientMethods(
  request: HetznerRequest,
): Pick<HetznerClient, 'updateServerLabels' | 'updateImageLabels' | 'getPrimaryIp'> {
  const updateLabels = (resource: string, labels: Record<string, string>) =>
    request(resource, undefined, { method: 'PUT', body: JSON.stringify({ labels }) })
  return {
    updateServerLabels: (id, labels) => updateLabels(`/servers/${id}`, labels),
    updateImageLabels: (id, labels) => updateLabels(`/images/${id}`, labels),
    async getPrimaryIp(id) {
      return (await request(`/primary_ips/${id}`, z.object({ primary_ip: primaryIpSchema })))
        .primary_ip
    },
  }
}
