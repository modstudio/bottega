import { PLATFORM_SLUG } from '../../shared/brand.ts'
import { jsonBody } from '../../shared/http-json.ts'
import { recordNoDestinationWrite } from '../../shared/record/no-destination-write-store.ts'
import { tracedRecordFetch } from '../../shared/record-call-trace.ts'
import { noDestinationWriteCause } from '../../shared/record-no-destination-write-contract.ts'
import type { NoDestinationWriteTelemetry } from '../../shared/record-no-destination-write-counter.ts'
import {
  hostedRequestSafetyStatement,
  RECORD_SIGN_IN_REMEDY,
  recordWriteSpaceRefusal,
} from '../../shared/record-remedies.ts'
import {
  RECORD_SPACE_HEADER_NAME,
  recordRequestHeaders,
} from '../../shared/record-request-headers.ts'
import {
  parseRecordSpaceMemberships,
  type RecordSpaceMembership,
} from '../../shared/record-space-membership.ts'
import {
  recordRequestNature,
  recordSpaceRequestDecision,
} from '../../shared/record-space-request.ts'
import {
  hostedNoDestinationWriteDecision,
  hostedWriteIsExempt,
} from './hosted-no-destination-write-decision.ts'

type RecordIdentity = {
  userId: string
  userName: string | null
  activeSpaceId: string
  memberships: RecordSpaceMembership[]
}

export type TaskSpaceIdentity =
  | ({ kind: 'authenticated'; spaceId: string; spaceIds: string[] } & Omit<
      RecordIdentity,
      'activeSpaceId'
    >)
  | { kind: 'refused-space'; refusedSpace: string }
  | { kind: 'refused-destination' }
  | { kind: 'unauthenticated' }
  | { kind: 'unavailable'; cause: string }

export const HOSTED_HUB_NO_DESTINATION_WRITE_SOURCE = 'hub' as const

export function recordIdentityDecision(
  status: number,
  value: unknown,
):
  | { kind: 'authenticated'; identity: RecordIdentity }
  | Exclude<
      TaskSpaceIdentity,
      { kind: 'authenticated' | 'refused-space' | 'refused-destination' }
    > {
  if (status === 401 || status === 403) return { kind: 'unauthenticated' }
  if (status < 200 || status >= 300) return { kind: 'unavailable', cause: String(status) }
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return { kind: 'unavailable', cause: String(status) }
  const object = value as Record<string, unknown>
  const user = object.user as Record<string, unknown> | undefined
  if (typeof user?.id !== 'string' || typeof object.activeSpaceId !== 'string')
    return { kind: 'unavailable', cause: String(status) }
  return {
    kind: 'authenticated',
    identity: {
      userId: user.id,
      userName: typeof user.name === 'string' && user.name.trim() ? user.name : null,
      activeSpaceId: object.activeSpaceId,
      memberships: parseRecordSpaceMemberships(object.memberships),
    },
  }
}

export function identityRefusalResponse(
  identity: Extract<TaskSpaceIdentity, { kind: 'unauthenticated' | 'unavailable' }>,
): Response {
  if (identity.kind === 'unauthenticated')
    return Response.json(
      { error: 'record session is missing or expired', remedy: RECORD_SIGN_IN_REMEDY },
      { status: 401 },
    )
  return Response.json(
    {
      error: `record API unavailable (${identity.cause})`,
      remedy: `${hostedRequestSafetyStatement('probe')}; retry`,
    },
    { status: 503 },
  )
}

export function identityRefusal(identity: TaskSpaceIdentity): Response | null {
  if (identity.kind === 'refused-destination') {
    const refusal = recordWriteSpaceRefusal()
    return Response.json(refusal.body, { status: refusal.status })
  }
  if (identity.kind === 'unauthenticated' || identity.kind === 'unavailable')
    return identityRefusalResponse(identity)
  return null
}

export function refusedSpaceResponse(space: string): Response {
  return Response.json(
    {
      error: `record space '${space}' is not among the caller's memberships`,
      remedy: `Run \`${PLATFORM_SLUG} record space list\` and choose a space where the caller is a member.`,
    },
    { status: 403 },
  )
}

export function assertAuthenticatedIdentity(
  identity: TaskSpaceIdentity,
): asserts identity is Extract<TaskSpaceIdentity, { kind: 'authenticated' }> {
  if (identity.kind !== 'authenticated') throw new Error('identity refusal returned no response')
}

export async function taskSpaceIdentity(
  request: Request,
  base: string,
  fetchImpl: typeof fetch,
  honorRequestedSpace: boolean,
  noDestinationWrite: NoDestinationWriteTelemetry,
): Promise<TaskSpaceIdentity> {
  const authorization = request.headers.get('authorization')
  if (!authorization) return { kind: 'unauthenticated' }
  let response: Response
  try {
    response = await tracedRecordFetch(
      `${base.replace(/\/$/, '')}/v1/whoami`,
      { headers: recordRequestHeaders({ headers: { authorization } }) },
      fetchImpl,
    )
  } catch (cause) {
    return { kind: 'unavailable', cause: cause instanceof Error ? cause.name : 'Error' }
  }
  if (response.status === 401 || response.status === 403) return { kind: 'unauthenticated' }
  const result = await jsonBody(response, `${base.replace(/\/$/, '')}/v1/whoami`)
  if (response.ok && !result.ok)
    return { kind: 'unavailable', cause: `non-json ${response.status}` }
  const body = result.ok ? result.value : null
  const identityDecision = recordIdentityDecision(response.status, body)
  if (identityDecision.kind !== 'authenticated') return identityDecision
  const { identity } = identityDecision
  const decision = recordSpaceRequestDecision(
    honorRequestedSpace ? request.headers.get(RECORD_SPACE_HEADER_NAME) : null,
    identity.activeSpaceId,
    identity.memberships,
  )
  if (!decision.allowed) return { kind: 'refused-space', refusedSpace: decision.requestedSpace }
  const measurement = hostedNoDestinationWriteDecision({
    method: request.method,
    requestedSpacePresent: request.headers.has(RECORD_SPACE_HEADER_NAME),
    routeHonorsRequestedSpace: honorRequestedSpace,
    identityOutcome: 'authenticated',
    pathname: new URL(request.url).pathname,
  })
  if (measurement.counted) {
    const decision = {
      spaceId: identity.activeSpaceId,
      route: measurement.route,
      cause: noDestinationWriteCause(request.headers.get('user-agent')),
    }
    await noDestinationWrite.counter.record(decision, () =>
      recordNoDestinationWrite(
        noDestinationWrite.database(),
        { userId: identity.userId, spaceId: identity.activeSpaceId },
        decision,
        HOSTED_HUB_NO_DESTINATION_WRITE_SOURCE,
      ),
    )
  }
  if (
    recordRequestNature(request.method) === 'write' &&
    !request.headers.has(RECORD_SPACE_HEADER_NAME) &&
    !hostedWriteIsExempt(request.method, new URL(request.url).pathname)
  )
    return { kind: 'refused-destination' }
  return {
    kind: 'authenticated',
    userId: identity.userId,
    userName: identity.userName,
    spaceId: decision.spaceId!,
    spaceIds: identity.memberships.map((row) => row.spaceId),
    memberships: identity.memberships,
  }
}
