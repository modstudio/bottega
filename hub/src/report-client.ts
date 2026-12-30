import { hostedApiFetch } from '../../shared/bounded-fetch.ts'
import { PLATFORM_SLUG } from '../../shared/brand.ts'
import { resolveHostedUrl } from '../../shared/hosted-url.ts'
import { jsonBody } from '../../shared/http-json.ts'
import { parseRecordSpaceMemberships } from '../../shared/record-space-membership.ts'
import {
  collectFriction,
  FRICTION_PATH,
  type FrictionRequest,
  frictionSpace,
} from './friction-report/report.ts'
import { type HostedRequestSafety, hostedRefusalError } from './hosted-refusal.ts'
import type {
  HostedReportSubscription,
  HostedSend,
  ReportSubscriptionWriteInput,
} from './hosted-reports.ts'
import { HOSTED_SEND_PAGE_SIZE } from './hosted-reports.ts'
import { type HostedSessionMethod, sendHostedSessionRequest } from './hosted-session-send.ts'
import { MISSING_HOSTED_URL_REMEDY } from './hosted-write-mode.ts'
import { personalRecordSpace } from './personal-record-space.ts'

import { readCommandIdentity } from './record-command-space.ts'

const TEST_REFUSAL = `${PLATFORM_SLUG} report client refuses a real hosted URL unless a stub is injected in tests`
const REMEDY = MISSING_HOSTED_URL_REMEDY
type ReportFetch = (input: string, init?: RequestInit) => Promise<Response>
export type ReportClientOptions = {
  baseUrl?: string
  token?: string | null
  fetch?: ReportFetch
  recordSpace?: string
}

async function request<T>(
  path: string,
  method: HostedSessionMethod,
  body?: unknown,
  options: ReportClientOptions = {},
  safety: HostedRequestSafety = 'probe',
): Promise<T> {
  const baseUrl = options.baseUrl ?? resolveHostedUrl()
  if (!baseUrl) throw new Error(`hosted hub is not configured. ${REMEDY}`)
  if (process.env.NODE_ENV === 'test' && !options.fetch) throw new Error(TEST_REFUSAL)
  const url = `${baseUrl.replace(/\/$/, '')}${path}`
  const common = {
    origin: baseUrl,
    url,
    body,
    token: options.token,
    safety,
    fetch: options.fetch ?? fetch,
  }
  const recordSpace = options.recordSpace ?? (await personalRecordSpace(options))
  const response = await sendHostedSessionRequest({ ...common, method, recordSpace })
  const bodyResult = await jsonBody(response, url)
  if (!bodyResult.ok)
    throw hostedRefusalError({
      status: response.status,
      statusText: response.statusText,
      safety,
    })
  const value = bodyResult.value as Record<string, unknown> | null
  if (!response.ok)
    throw hostedRefusalError({
      status: response.status,
      statusText: response.statusText,
      body: value,
      safety,
    })
  return value as T
}

export async function hostedSendChanges(cursor: string | null, options?: ReportClientOptions) {
  const query = new URLSearchParams({ limit: String(HOSTED_SEND_PAGE_SIZE) })
  if (cursor) query.set('cursor', cursor)
  return request<{ sends: HostedSend[]; cursor: string | null; more: boolean }>(
    `/v1/sends?${query}`,
    'GET',
    undefined,
    options,
  )
}
export const hostedMirrorReports = (body: unknown, options?: ReportClientOptions) =>
  request<{ upserted: number }>('/v1/sends/mirror', 'PUT', body, options, 'idempotent')
export const hostedReportCounts = (options?: ReportClientOptions) =>
  request<{ sends: number }>('/v1/sends/counts', 'GET', undefined, options)
export const hostedListReportSubscriptions = (options?: ReportClientOptions) =>
  request<{ subscriptions: HostedReportSubscription[] }>(
    '/v1/report-subscriptions',
    'GET',
    undefined,
    options,
  )
export const hostedCreateReportSubscription = (
  body: ReportSubscriptionWriteInput,
  options?: ReportClientOptions,
) =>
  request<HostedReportSubscription>(
    '/v1/report-subscriptions',
    'POST',
    body,
    options,
    'non-idempotent',
  )
export const hostedUnsubscribeReportSubscription = (id: string, options?: ReportClientOptions) =>
  request<{ id: string; deleted: boolean }>(
    `/v1/report-subscriptions/${id}`,
    'DELETE',
    undefined,
    options,
    'idempotent',
  )

export async function hostedWeeklyFriction(input: FrictionRequest) {
  const { memberships } = await readCommandIdentity(hostedApiFetch)
  const spaces = parseRecordSpaceMemberships(memberships).sort((a, b) =>
    a.slug.localeCompare(b.slug),
  )
  if (!spaces.length || spaces.length !== memberships.length)
    throw new Error(
      `Could not resolve all record spaces. Run \`${PLATFORM_SLUG} record space list\` to check membership.`,
    )
  const query = new URLSearchParams({ weeks: String(input.weeks), at: input.at })
  if (input.project) query.set('project', input.project)
  return collectFriction(input, spaces, async ({ spaceId }) => {
    const result = await request<unknown>(`${FRICTION_PATH}?${query}`, 'GET', undefined, {
      recordSpace: spaceId,
      fetch: hostedApiFetch,
    })
    return frictionSpace.parse(result)
  })
}
