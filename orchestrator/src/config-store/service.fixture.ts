// concern: config-store-test-fixture
/** In-process config store used by callers that must prove real path resolution. */

import type { CredentialPreferencePayload } from '../../../shared/credential.ts'
import type { ConfigValue } from './record-client.ts'
import { ConfigValueRecordClientError } from './record-client.ts'
import { createConfigStore } from './service.ts'

function deleteFixtureRow(
  rows: Array<ConfigValue & { ownerSpaceId: string }>,
  address: Pick<ConfigValue, 'path' | 'scope' | 'projectId' | 'mode' | 'environment'>,
  destination: { destinationSpaceId: string },
) {
  const index = rows.findIndex(
    (row) =>
      row.ownerSpaceId === destination.destinationSpaceId &&
      row.path === address.path &&
      row.scope === address.scope &&
      row.projectId === address.projectId &&
      row.mode === address.mode &&
      row.environment === address.environment,
  )
  if (index >= 0) rows.splice(index, 1)
  return { deleted: true as const }
}

export function configStoreFixture(
  input: {
    preferences?: CredentialPreferencePayload[]
    failOpen?: boolean
    behind?: number
    finishAfterSave?: (spaceId: string, retry: string) => Promise<string[]>
  } = {},
) {
  const rows: Array<ConfigValue & { ownerSpaceId: string }> = []
  let next = 0
  const record = {
    async list(filters: { path?: string }, destination: { destinationSpaceId: string }) {
      return rows
        .filter(
          (row) =>
            row.ownerSpaceId === destination.destinationSpaceId &&
            (!filters.path || row.path === filters.path),
        )
        .map(({ ownerSpaceId: _owner, ...row }) => row)
    },
    async get(
      address: Pick<ConfigValue, 'path' | 'scope' | 'projectId' | 'mode' | 'environment'>,
      destination: { destinationSpaceId: string },
    ) {
      const found = rows.find(
        (row) =>
          row.ownerSpaceId === destination.destinationSpaceId &&
          row.path === address.path &&
          row.scope === address.scope &&
          row.projectId === address.projectId &&
          row.mode === address.mode &&
          row.environment === address.environment,
      )
      if (!found) throw new ConfigValueRecordClientError(404, 'config value not found')
      const { ownerSpaceId: _owner, ...row } = found
      return row
    },
    async put(
      value: Omit<ConfigValue, 'id' | 'rowVersion' | 'updatedAt'>,
      destination: { destinationSpaceId: string },
    ) {
      const existing = rows.find(
        (row) =>
          row.ownerSpaceId === destination.destinationSpaceId &&
          row.path === value.path &&
          row.scope === value.scope &&
          row.projectId === value.projectId &&
          row.mode === value.mode &&
          row.environment === value.environment,
      )
      const written = {
        ...value,
        id: existing?.id ?? crypto.randomUUID(),
        rowVersion: (existing?.rowVersion ?? 0) + 1,
        updatedAt: new Date(0).toISOString(),
        reachSpaceIds: value.reachSpaceIds ?? null,
        dekId: value.dekId ?? null,
        hint: value.hint ?? null,
        ownerSpaceId: destination.destinationSpaceId,
      } as ConfigValue & { ownerSpaceId: string }
      if (existing) rows.splice(rows.indexOf(existing), 1, written)
      else rows.push(written)
      const { ownerSpaceId: _owner, ...row } = written
      return { ...row, behind: input.behind }
    },
    async delete(
      address: Pick<ConfigValue, 'path' | 'scope' | 'projectId' | 'mode' | 'environment'>,
      destination: { destinationSpaceId: string },
    ) {
      return deleteFixtureRow(rows, address, destination)
    },
  }
  const store = createConfigStore({
    record: record as never,
    finishAfterSave: input.finishAfterSave,
    identity: async () => ({ userId: 'fixture-user', personalSpaceId: 'personal-space' }),
    readCredentialPreferences: async () => input.preferences ?? [],
    crypto: {
      seal: async ({ value }) => ({
        envelope: `sealed:${value}`,
        dekId: crypto.randomUUID(),
        hint: 'fixt…text',
      }),
      open: async ({ row }) => {
        if (input.failOpen) throw new Error('cannot open')
        next += 1
        return row.envelope?.replace(/^sealed:/, '') ?? `fixture-${next}`
      },
    },
  })
  return {
    store,
    rows,
    project: { id: null, spaceId: 'fixture-space', destinationSpaceId: 'fixture-space' },
  }
}
