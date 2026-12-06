// concern: record API tenant refusal
/** Resolves request tenants, records destination-less-write telemetry, and renders destination-policy refusals. */

import type { Context } from 'hono'
import { HTTPException } from 'hono/http-exception'
import {
  recordCrossSpaceDestinationRefusal,
  recordWriteSpaceRefusal,
} from '../../../shared/record-remedies.ts'
import { recordRequestNature } from '../../../shared/record-space-request.ts'
import { requestTenant } from './record-api-tenant.ts'
import {
  type RecordWriteTelemetryEnvironment,
  recordDestinationlessWrite,
} from './record-api-write-telemetry.ts'
import type { ConfigTenant } from './record-config.ts'
import { recordRequestReadKind } from './record-keyed-read.ts'

const RECORD_API_POST_READ_ROUTES = new Set([
  '/v1/task-flow/presence',
  '/v1/task-flow/stage-summaries',
])

type Tenant = Omit<ConfigTenant, 'spaceIds'> & { spaceIds: string[]; uuidKeyedRead?: true }

export function refusingRequestTenant(
  context: Context<RecordWriteTelemetryEnvironment>,
  recordUrl: string,
  acrossReadableSpaces = false,
): Tenant | null {
  const route = context.req.path
  const nature =
    context.req.method === 'POST' && RECORD_API_POST_READ_ROUTES.has(route)
      ? 'read'
      : recordRequestNature(context.req.method)
  if (nature === 'write') recordDestinationlessWrite(context)
  const readKind = recordRequestReadKind(route, (name) => context.req.query(name))
  const tenant = requestTenant(
    context.get('identity'),
    context.get('destinationSpaceId'),
    nature,
    recordUrl,
    route,
    readKind,
    acrossReadableSpaces,
  )
  if (tenant && 'refused' in tenant) {
    const refusal =
      tenant.refused === 'cross-space-destination'
        ? recordCrossSpaceDestinationRefusal()
        : recordWriteSpaceRefusal()
    throw new HTTPException(refusal.status, {
      res: Response.json(refusal.body, { status: refusal.status }),
    })
  }
  return tenant
}
