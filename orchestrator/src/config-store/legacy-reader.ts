// concern: config-store-legacy-reader
/** Reads, opens, and deletes the legacy config_secret rows without config-service imports. */

import { type ConfigClient, ConfigClientError } from '../../../shared/config-client.ts'
import { HostedOpenError } from '../../../shared/hosted-secret-opening.ts'
import { openHostedSecretRow } from '../../../shared/hosted-secret-row.ts'
import type { LegacyConfigRow } from './migrate-decision.ts'

export type UnreachableLegacySpace = { spaceId: string; slug: string; reason: string }
type LegacyConfigListing = {
  rows: LegacyConfigRow[]
  unreachableSpaces: UnreachableLegacySpace[]
}
export type LegacyConfigReader = {
  list(): Promise<LegacyConfigListing>
  open(
    row: LegacyConfigRow,
  ): Promise<{ kind: 'opened'; value: string } | { kind: 'not-openable-here' }>
  delete(row: LegacyConfigRow): Promise<void>
}

const permissionRefusal = (error: unknown) =>
  error instanceof ConfigClientError &&
  error.reason === 'response' &&
  (error.status === 401 || error.status === 403)

const isHostedSecretNotOpenableHere = (error: unknown) =>
  error instanceof HostedOpenError && error.reason === 'missing-wrap'

export function createLegacyConfigReader(client: ConfigClient): LegacyConfigReader {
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
          rows.push(...listed.map((row) => ({ ...row, destinationSpaceId: membership.space_id })))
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
      try {
        const value = await openHostedSecretRow(client, row, destination)
        return { kind: 'opened', value: new TextDecoder('utf-8', { fatal: true }).decode(value) }
      } catch (error) {
        if (isHostedSecretNotOpenableHere(error)) {
          return { kind: 'not-openable-here' }
        }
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
