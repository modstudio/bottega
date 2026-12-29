import { expect, test } from 'bun:test'
import { configClient } from '../../../shared/config-client.ts'
import { newRecordId } from '../../../shared/record/schema.ts'
import { createHostedRecordFixture, pgliteSql } from '../../test/fixtures/hosted-record.ts'
import { idleRecordApiDeps, idleSubjectDeps } from '../../test/fixtures/record-api.ts'
import { recordApiTestApp } from '../../test/fixtures/record-api-app.ts'
import { installRecordPool } from '../../test/fixtures/record-pool-injection.ts'
import { createConfigValueRecordClient } from '../config-store/record-client.ts'
import * as legacyRecord from './record-config.ts'
import * as typedRecord from './record-config-value.ts'

const address = {
  path: 'fixture/token',
  variable: 'FIXTURE_TOKEN',
  hint: 'fixture-hint',
  type: 'token' as const,
  mode: 'live',
  environment: 'local',
  scope: 'space' as const,
  projectId: null,
}
const legacyAddress = { scope: 'space' as const, environment: 'default' }

async function withResealRoutes(
  work: (fixture: {
    typed: ReturnType<typeof createConfigValueRecordClient>
    legacy: ReturnType<typeof configClient>
    destination: { destinationSpaceId: string }
    createKey: (version: number) => Promise<string>
  }) => Promise<void>,
) {
  const spaceId = newRecordId()
  const userId = newRecordId()
  const database = await createHostedRecordFixture({ spaceId, userId })
  const url = 'postgres://config-reseal-race.test/record'
  const restore = installRecordPool(url, pgliteSql(database))
  const who = { spaceId, userId, spaceIds: [spaceId], url }
  try {
    await database.exec('RESET ROLE')
    await database.query('UPDATE membership SET config_access=true WHERE space_id=$1', [spaceId])
    await database.exec('SET ROLE record_actor')
    const app = recordApiTestApp(
      {
        user: { id: userId, email: 'member@example.test' },
        activeSpaceId: spaceId,
        personalSpaceId: spaceId,
        memberships: [
          {
            space_id: spaceId,
            slug: 'mirror-test',
            name: 'Mirror test',
            role: 'owner',
            permission: 'write',
          },
        ],
      },
      { ...idleSubjectDeps(), ...idleRecordApiDeps() },
      { ...legacyRecord, ...typedRecord, recordUrl: url },
    )
    const baseUrl = 'https://reseal-race.example.test'
    const token = 'fixture-token'
    const transport = async (input: RequestInfo | URL, init?: RequestInit) =>
      app.request(new Request(input, init))
    await work({
      typed: createConfigValueRecordClient({ baseUrl, token, transport }),
      legacy: configClient({ BOTTEGA_RECORD_API_URL: baseUrl }, transport, token),
      destination: { destinationSpaceId: spaceId },
      async createKey(version) {
        const dekId = newRecordId()
        await legacyRecord.createDataKey({ ...who, dekId, version, wraps: [] })
        return dekId
      },
    })
  } finally {
    restore()
    await database.close()
  }
}

test('both write routes refuse a stale rotation even with the current row version and a writable middle key', async () => {
  await withResealRoutes(async ({ typed, legacy, destination, createKey }) => {
    const old = await createKey(1)
    const envelope = 'AQ'
    const firstTyped = await typed.put(
      { ...address, envelope, dekId: old, expectedRowVersion: null },
      destination,
    )
    const firstLegacy = await legacy.putSecret(
      'TOKEN',
      { ...legacyAddress, envelope, dekId: old, expectedRowVersion: null },
      destination,
    )
    const middle = await createKey(2)
    const newest = await createKey(3)
    // The newer rotation writes after the middle key has been created, before its finish reads the rows.
    await typed.put(
      { ...address, envelope, dekId: newest, expectedRowVersion: firstTyped.rowVersion },
      destination,
    )
    await legacy.putSecret(
      'TOKEN',
      { ...legacyAddress, envelope, dekId: newest, expectedRowVersion: firstLegacy.rowVersion },
      destination,
    )
    const currentTyped = await typed.get(address, destination)
    const currentLegacy = await legacy.getSecret('TOKEN', 'space', 'default', destination)
    expect(
      (await legacy.listDataKeys(destination)).find(({ id }) => id === middle)?.retiredAt,
    ).toBeNull()
    await expect(
      typed.put(
        {
          ...address,
          envelope,
          dekId: middle,
          expectedRowVersion: currentTyped.rowVersion,
          expectedRowId: currentTyped.id,
        },
        destination,
      ),
    ).rejects.toMatchObject({ status: 409 })
    await expect(
      legacy.putSecret(
        'TOKEN',
        {
          ...legacyAddress,
          envelope,
          dekId: middle,
          expectedRowVersion: currentLegacy.rowVersion,
          expectedRowId: currentLegacy.id,
        },
        destination,
      ),
    ).rejects.toMatchObject({ status: 409 })
    expect(await typed.get(address, destination)).toEqual(currentTyped)
    expect(await legacy.getSecret('TOKEN', 'space', 'default', destination)).toEqual(currentLegacy)
  })
})

test('both write routes refuse a replacement with the same address and row version', async () => {
  await withResealRoutes(async ({ typed, legacy, destination, createKey }) => {
    const old = await createKey(1)
    const current = await createKey(2)
    const typedCreate = { ...address, dekId: old, expectedRowVersion: null }
    const legacyCreate = { ...legacyAddress, dekId: old, expectedRowVersion: null }
    await typed.put({ ...typedCreate, envelope: 'AQ' }, destination)
    await legacy.putSecret('TOKEN', { ...legacyCreate, envelope: 'AQ' }, destination)
    const firstTyped = await typed.get(address, destination)
    const firstLegacy = await legacy.getSecret('TOKEN', 'space', 'default', destination)
    await typed.delete({ ...address, expectedRowVersion: firstTyped.rowVersion }, destination)
    await legacy.deleteSecret(
      'TOKEN',
      { ...legacyAddress, expectedRowVersion: firstLegacy.rowVersion },
      destination,
    )
    const newTyped = await typed.put({ ...typedCreate, envelope: 'Ag' }, destination)
    const newLegacy = await legacy.putSecret(
      'TOKEN',
      { ...legacyCreate, envelope: 'Ag' },
      destination,
    )
    expect(newTyped.rowVersion).toBe(firstTyped.rowVersion)
    expect(newLegacy.rowVersion).toBe(firstLegacy.rowVersion)
    expect(newTyped.id).not.toBe(firstTyped.id)
    expect(newLegacy.id).not.toBe(firstLegacy.id)
    await expect(
      typed.put(
        {
          ...address,
          dekId: current,
          envelope: 'Aw',
          expectedRowVersion: firstTyped.rowVersion,
          expectedRowId: firstTyped.id,
        },
        destination,
      ),
    ).rejects.toMatchObject({ status: 409 })
    await expect(
      legacy.putSecret(
        'TOKEN',
        {
          ...legacyAddress,
          dekId: current,
          envelope: 'Aw',
          expectedRowVersion: firstLegacy.rowVersion,
          expectedRowId: firstLegacy.id,
        },
        destination,
      ),
    ).rejects.toMatchObject({ status: 409 })
    expect(await typed.get(address, destination)).toMatchObject({
      id: newTyped.id,
      envelope: 'Ag',
      dekId: old,
    })
    expect(await legacy.getSecret('TOKEN', 'space', 'default', destination)).toMatchObject({
      id: newLegacy.id,
      envelope: 'Ag',
      dekId: old,
    })
  })
})
