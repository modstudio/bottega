import { expect, spyOn, test } from 'bun:test'
import {
  type ConfigClient,
  ConfigClientError,
  type ConfigSecret,
} from '../../../shared/config-client.ts'
import { HostedOpenError } from '../../../shared/hosted-secret-opening.ts'
import * as hostedSecretRow from '../../../shared/hosted-secret-row.ts'
import { createLegacyConfigReader } from './legacy-reader.ts'
import type { LegacyConfigRow } from './migrate-decision.ts'

const legacyRow = (overrides: Partial<LegacyConfigRow> = {}): LegacyConfigRow => ({
  id: 'legacy-id',
  key: 'LEGACY_TOKEN',
  environment: 'default',
  scope: 'user',
  projectId: 'project-id',
  provider: null,
  name: null,
  type: null,
  hint: 'fixt…cret',
  mode: null,
  reachSpaceIds: null,
  dekId: 'dek-id',
  rowVersion: 7,
  updatedAt: new Date(0).toISOString(),
  destinationSpaceId: 'space-id',
  ...overrides,
})

const client = (overrides: Partial<ConfigClient> = {}) =>
  ({
    whoami: async () => ({
      user: { id: 'user-id' },
      activeSpaceId: 'space-a',
      personalSpaceId: 'space-a',
      memberships: [
        { space_id: 'space-a', slug: 'alpha', permission: 'member' },
        { space_id: 'space-b', slug: 'beta', permission: 'member' },
      ],
    }),
    listSecrets: async () => [],
    deleteSecret: async () => ({ deleted: true as const }),
    ...overrides,
  }) as unknown as ConfigClient

test('list records permission-refused spaces and keeps rows from reachable memberships', async () => {
  for (const status of [401, 403]) {
    const reader = createLegacyConfigReader(
      client({
        listSecrets: async (_environment, destination) => {
          if (!destination) throw new Error('expected a destination space')
          if (destination.destinationSpaceId === 'space-b')
            throw new ConfigClientError('response', '/v1/config/secrets', status)
          return [legacyRow()] as ConfigSecret[]
        },
      }),
    )
    const listing = await reader.list()
    expect(listing.rows).toEqual([legacyRow({ destinationSpaceId: 'space-a' })])
    expect(listing.unreachableSpaces).toEqual([
      { spaceId: 'space-b', slug: 'beta', reason: 'permission refused' },
    ])
  }
})

test('named-space migration lists only the selected membership’s legacy rows', async () => {
  const destinations: unknown[] = []
  const reader = createLegacyConfigReader(
    client({
      listSecrets: async (_environment, destination) => {
        destinations.push(destination)
        return [legacyRow({ id: destination?.destinationSpaceId })] as ConfigSecret[]
      },
    }),
    'space-b',
  )
  expect(await reader.list()).toEqual({
    rows: [legacyRow({ id: 'space-b', destinationSpaceId: 'space-b' })],
    unreachableSpaces: [],
  })
  expect(destinations).toEqual([{ destinationSpaceId: 'space-b' }])
})

test('list rethrows a non-permission client failure', async () => {
  const error = new ConfigClientError('response', '/v1/config/secrets', 500)
  const reader = createLegacyConfigReader(
    client({ listSecrets: async () => Promise.reject(error) }),
  )
  await expect(reader.list()).rejects.toBe(error)
})

test('open classifies only a missing wrap as not openable here', async () => {
  const open = spyOn(hostedSecretRow, 'openHostedSecretRow')
  const reader = createLegacyConfigReader(client())
  open.mockRejectedValueOnce(new HostedOpenError('missing-wrap', 'no wrap'))
  expect(await reader.open(legacyRow())).toEqual({ kind: 'not-openable-here' })

  const untrusted = new HostedOpenError('untrusted-sender', 'untrusted')
  open.mockRejectedValueOnce(untrusted)
  await expect(reader.open(legacyRow())).rejects.toBe(untrusted)
  open.mockRestore()
})

test('delete passes the legacy row version and full destination address', async () => {
  const calls: unknown[][] = []
  const reader = createLegacyConfigReader(
    client({
      deleteSecret: async (...input) => {
        calls.push(input)
        return { deleted: true }
      },
    }),
  )
  await reader.delete(legacyRow())
  expect(calls).toEqual([
    [
      'LEGACY_TOKEN',
      { scope: 'user', environment: 'default', expectedRowVersion: 7 },
      { destinationSpaceId: 'space-id', projectId: 'project-id' },
    ],
  ])
})
