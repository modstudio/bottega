import {
  type HostedRequestSafety,
  hostedRequestSafetyStatement,
} from '../../shared/record-remedies.ts'
import { REVISION_CONFLICT_CODE } from '../../shared/revision-conflict-code.ts'

export type { HostedRequestSafety } from '../../shared/record-remedies.ts'

export type HostedRefusalError = Error & { status?: number }

export type HostedRevisionConflictRefusal = HostedRefusalError & {
  status: 409
  table: string
  id: string
  index: number
  field?: string
  currentValue?: unknown
  currentRevision: string | null
}

type HostedRefusal = {
  status?: number
  statusText?: string
  body?: unknown
  safety: HostedRequestSafety
}

function objectBody(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function retryStatement(refusal: HostedRefusal): string {
  if (
    refusal.safety === 'probe' ||
    (refusal.status !== undefined && refusal.status >= 400 && refusal.status < 500)
  )
    return hostedRequestSafetyStatement('probe')
  return hostedRequestSafetyStatement(refusal.safety)
}

export function hostedRefusalError(refusal: HostedRefusal): HostedRefusalError {
  const body = objectBody(refusal.body)
  const status = refusal.status === undefined ? 'network error' : String(refusal.status)
  const detail =
    typeof body?.error === 'string' && body.error.trim()
      ? body.error
      : refusal.statusText?.trim() || status
  const serverRemedy =
    typeof body?.remedy === 'string' && body.remedy.trim() ? body.remedy.trim() : null
  const retry = retryStatement(refusal)
  const serverStatesWriteOutcome = (['probe', 'idempotent', 'non-idempotent'] as const).some(
    (safety) => serverRemedy?.toLowerCase().includes(hostedRequestSafetyStatement(safety)),
  )
  const remedies = [
    serverRemedy,
    serverStatesWriteOutcome || serverRemedy?.toLowerCase().includes(retry) ? null : retry,
  ]
    .filter((value): value is string => value !== null)
    .map((value) => value.replace(/[.\s]+$/, ''))
  const conflict =
    refusal.status === 409 &&
    body?.code === REVISION_CONFLICT_CODE &&
    typeof body.table === 'string' &&
    typeof body.id === 'string' &&
    Number.isInteger(body.index) &&
    (body.field === undefined || typeof body.field === 'string') &&
    (body.currentRevision === null || typeof body.currentRevision === 'string')
      ? {
          table: body.table,
          id: body.id,
          index: body.index as number,
          ...(body.field === undefined
            ? {}
            : { field: body.field, currentValue: body.currentValue }),
          currentRevision: body.currentRevision as string | null,
        }
      : null
  return Object.assign(
    new Error(`hosted hub refused the request (${status}): ${detail}. ${remedies.join('. ')}`),
    { status: refusal.status, ...(conflict ?? {}) },
  )
}

export function isHostedRevisionConflictRefusal(
  error: unknown,
): error is HostedRevisionConflictRefusal {
  if (!(error instanceof Error)) return false
  const value = error as Partial<HostedRevisionConflictRefusal>
  return (
    value.status === 409 &&
    typeof value.table === 'string' &&
    typeof value.id === 'string' &&
    typeof value.index === 'number' &&
    (value.field === undefined || typeof value.field === 'string') &&
    (value.currentRevision === null || typeof value.currentRevision === 'string')
  )
}
