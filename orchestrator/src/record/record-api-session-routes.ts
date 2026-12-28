// concern: record-api-session-routes
/** Composes authenticated session routes, including the SSH routes that use active-space scope. */

import type { Context, Hono } from 'hono'
import {
  type RecordInvitationRouteDeps,
  registerRecordInvitationRoute,
} from './record-api-invitations.ts'
import { type RecordMachineRouteDeps, registerRecordMachineRoutes } from './record-api-machine.ts'
import {
  type RoutingEvidenceRouteDeps,
  registerRecordRoutingEvidenceRoute,
} from './record-api-routing-evidence.ts'
import { type RecordSshHostRouteDeps, registerRecordSshHostRoutes } from './record-api-ssh-host.ts'
import { type RecordSyncRouteDeps, registerRecordSyncRoute } from './record-api-sync.ts'
import { registerRecordTrialSpaceRoutes } from './record-api-trial-space-routes.ts'
import type { RecordIdentity } from './record-auth.ts'

type ApiEnvironment = {
  Variables: {
    identity: RecordIdentity
    destinationSpaceId?: string
  }
}
export type RecordSessionRouteDeps = RecordMachineRouteDeps &
  RecordSshHostRouteDeps &
  RecordInvitationRouteDeps &
  RecordSyncRouteDeps &
  RoutingEvidenceRouteDeps &
  Partial<Parameters<typeof registerRecordTrialSpaceRoutes>[1]>

export function registerRecordSessionRoutes(
  app: Hono<ApiEnvironment>,
  deps: RecordSessionRouteDeps,
  spaceScope: {
    scope(context: Context<ApiEnvironment>): unknown | null
    noSpace(context: Context<ApiEnvironment>): Response
  },
): void {
  registerRecordMachineRoutes(app, deps)
  registerRecordSshHostRoutes(app, deps, spaceScope)
  registerRecordInvitationRoute(app, deps)
  registerRecordSyncRoute(app, deps)
  registerRecordRoutingEvidenceRoute(app, deps)
  if (deps.recordUrl && (deps.deleteTrialSpace || deps.deleteSpace))
    registerRecordTrialSpaceRoutes(app, {
      ...deps,
      recordUrl: deps.recordUrl,
    })
}
