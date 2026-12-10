// concern: config-store-legacy-reader
/** Reads, opens, and deletes the legacy config_secret rows without config-service imports. */

import {
  type ConfigClient,
  ConfigClientError,
  type ConfigSecret,
  type MachineKey,
} from '../../../shared/config-client.ts'
import {
  HostedOpenError,
  hostedSecretIdentity,
  missingHostedDataKeyWrapError,
  openHostedSecret,
} from '../../../shared/hosted-secret-opening.ts'
import type { MachineKeyPair } from '../../../shared/secret-envelope.ts'
import type { TrustedKeys } from '../../../shared/trust-log-keys.ts'
import type { LegacyConfigRow } from './migrate-decision.ts'

export type UnreachableLegacySpace = { spaceId: string; slug: string; reason: string }
export type LegacyConfigListing = {
  rows: LegacyConfigRow[]
  unreachableSpaces: UnreachableLegacySpace[]
}
export type LegacyConfigReader = {
  list(): Promise<LegacyConfigListing>
  open(row: LegacyConfigRow): Promise<string>
  delete(row: LegacyConfigRow): Promise<void>
}

type LegacyReaderDeps = {
  machine(): Promise<MachineKey & MachineKeyPair>
  trust(spaceId: string): Promise<TrustedKeys>
}

const permissionRefusal = (error: unknown) =>
  error instanceof ConfigClientError &&
  error.reason === 'response' &&
  (error.status === 401 || error.status === 403)

export function createLegacyConfigReader(
  client: ConfigClient,
  deps: LegacyReaderDeps,
): LegacyConfigReader {
  return {
    async list() {
      const identity = await client.whoami()
      const rows: LegacyConfigRow[] = []
      const unreachableSpaces: UnreachableLegacySpace[] = []
      for (const membership of identity.memberships) {
        try {
          const listed = await client.listSecrets(null, {
            destinationSpaceId: membership.space_id,
          })
          rows.push(
            ...listed.map((row) => ({ ...row, destinationSpaceId: membership.space_id })),
          )
        } catch (error) {
          if (!permissionRefusal(error)) throw error
          unreachableSpaces.push({
            spaceId: membership.space_id,
            slug: membership.slug,
            reason: 'permission refused',
          })
        }
      }
      return { rows, unreachableSpaces }
    },
    async open(row) {
      const destination = {
        destinationSpaceId: row.destinationSpaceId,
        projectId: row.projectId ?? null,
      }
      const machine = await deps.machine()
      const identity = await hostedSecretIdentity(client, destination, machine)
      const [full, key, trust] = await Promise.all([
        client.getSecret(row.key, row.scope, row.environment, destination),
        client.getDataKey(row.dekId, machine.keyId, destination),
        deps.trust(row.destinationSpaceId),
      ])
      try {
        const value = await openHostedSecret({
          row: full,
          key,
          machine,
          trust,
          expected: { key: row.key, scope: row.scope, environment: row.environment },
          identity,
        })
        return new TextDecoder('utf-8', { fatal: true }).decode(value)
      } catch (error) {
        if (error instanceof HostedOpenError && error.reason === 'missing-wrap')
          throw await missingHostedDataKeyWrapError(client, identity, machine)
        throw error
      }
    },
    async delete(row) {
      await client.deleteSecret(
        row.key,
        {
          scope: row.scope,
          environment: row.environment,
          expectedRowVersion: row.rowVersion,
        },
        {
          destinationSpaceId: row.destinationSpaceId,
          projectId: row.projectId ?? null,
        },
      )
    },
  }
}
