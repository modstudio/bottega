import { expect, test } from 'bun:test'
import { configClient } from '../../../shared/config-client.ts'
import type { ConfigValue } from '../../../shared/config-store-read.ts'
import { machineKeyId } from '../../../shared/machine-key-id.ts'
import { newRecordId } from '../../../shared/record/schema.ts'
import {
  generateDataKey,
  generateMachineKeyPair,
  openValue,
  sealValue,
} from '../../../shared/secret-envelope.ts'
import { createHostedRecordFixture, pgliteSql } from '../../test/fixtures/hosted-record.ts'
import { idleRecordApiDeps, idleSubjectDeps } from '../../test/fixtures/record-api.ts'
import { recordApiTestApp } from '../../test/fixtures/record-api-app.ts'
import { installRecordPool } from '../../test/fixtures/record-pool-injection.ts'
import { finishRotation, rotationWarnings } from '../config/rotation-finish.ts'
import { createConfigValueRecordClient } from '../config-store/record-client.ts'
import { createConfigStore } from '../config-store/service.ts'
import { typedRotation } from '../config-store/typed-rotation.ts'
import * as recordConfig from './record-config.ts'
import { type ConfigTenant, putConfigSecret, retireDataKey } from './record-config.ts'
import * as typedRecord from './record-config-value.ts'
import { getConfigValue, listConfigValues, putConfigValue } from './record-config-value.ts'

test.each(['another row', 'the last waiting row'] as const)(
  'retirement after saving %s sees both tables across members',
  verifyRetirementAfterSave,
)

async function verifyRetirementAfterSave(save: 'another row' | 'the last waiting row') {
  const spaceId = newRecordId()
  const userId = newRecordId()
  const otherId = newRecordId()
  const oldId = newRecordId()
  const currentId = newRecordId()
  const database = await createHostedRecordFixture({ spaceId, userId })
  const url = 'postgres://config-retirement.test/record'
  const restore = installRecordPool(url, pgliteSql(database))
  const tenant = { url, spaceId, userId, spaceIds: [spaceId] }
  const other = { ...tenant, userId: otherId }
  try {
    await database.exec('RESET ROLE')
    await database.query(
      `INSERT INTO "user" (id,email,name,created_at) VALUES ($1,'other@example.test','Other',now())`,
      [otherId],
    )
    await database.query(
      `INSERT INTO membership (id,space_id,user_id,role,permission,created_at)
     VALUES ($1,$2,$3,'member','write',now())`,
      [newRecordId(), spaceId, otherId],
    )
    await database.query(
      'INSERT INTO secret_dek (id,space_id,version,created_at) VALUES ($1,$3,1,now()),($2,$3,2,now())',
      [oldId, currentId, spaceId],
    )
    await database.query('UPDATE membership SET config_access=true WHERE space_id=$1', [spaceId])
    await database.exec('SET ROLE record_actor')

    const oldDek = generateDataKey()
    const currentDek = generateDataKey()
    const secret = {
      scope: 'user' as const,
      environment: 'local',
      mode: 'live',
      path: 'fixture/token',
      variable: 'FIXTURE_TOKEN',
      type: 'token' as const,
      hint: 'fixture-hint',
      envelope: sealValue({
        dek: oldDek,
        plaintext: new TextEncoder().encode('test-vault-secret'),
        valueContext: context(other, oldId, 1),
      }),
      dekId: oldId,
      expectedRowVersion: null,
    }
    const saved = await putConfigValue({ ...other, ...secret })
    expect(saved.behind).toBe(1)
    expect(await listConfigValues(tenant)).toEqual([])
    const legacy = {
      key: 'TOKEN',
      scope: 'space' as const,
      environment: 'default',
      dekId: oldId,
      envelope: new Uint8Array([1]),
      expectedRowVersion: null,
    }
    const older = await putConfigSecret({ ...tenant, ...legacy })
    expect(await retireDataKey({ ...tenant, dekId: oldId })).toEqual({
      retired: false,
      waiting: 2,
    })
    await putConfigSecret({
      ...tenant,
      ...legacy,
      dekId: currentId,
      expectedRowVersion: older.rowVersion,
    })
    const plain = await putConfigValue({
      ...tenant,
      scope: 'space',
      environment: 'local',
      mode: 'default',
      path: 'fixture/url',
      variable: 'FIXTURE_URL',
      type: 'url',
      plainValue: 'https://example.test',
      expectedRowVersion: null,
    })
    expect(plain.behind).toBe(0)
    expect(await retireDataKey({ ...tenant, dekId: oldId })).toEqual({
      retired: false,
      waiting: 1,
    })
    const deks = new Map([
      [oldId, oldDek],
      [currentId, currentDek],
    ])
    const revoker = await memberStore(tenant, currentId, deks)
    expect(await revoker.finish()).toEqual([
      '1 secret of another member is still on the old key; it moves when its owner next saves a config value.',
    ])
    expect(revoker.opened).toEqual([])
    expect((await getConfigValue({ ...other, ...secret }))?.rowVersion).toBe(1)

    const owner = await memberStore(other, currentId, deks)
    const project = { id: null, spaceId, destinationSpaceId: spaceId }
    const lastWaitingRow = save === 'the last waiting row'
    const write = await owner.store.setConfig(
      lastWaitingRow
        ? {
            path: secret.path,
            type: 'token',
            value: 'replacement-fixture-value',
            scope: 'personal',
            project,
            mode: 'live',
          }
        : {
            path: 'fixture/service/url',
            type: 'url',
            value: 'https://example.test',
            scope: 'personal',
            project,
          },
    )
    expect(write.finish).toBeFunction()
    expect(await write.finish?.('config set')).toEqual([])
    const updated = await getConfigValue({ ...other, ...secret })
    expect(updated).toMatchObject({ dekId: currentId, rowVersion: 2 })
    if (lastWaitingRow) {
      expect(owner.opened).toEqual([currentId])
      const noBacklog = await owner.store.setConfig({
        path: 'fixture/service/url',
        type: 'url',
        value: 'https://example.test',
        scope: 'personal',
        project,
      })
      expect(noBacklog.finish).toBeUndefined()
    } else {
      expect(updated?.hint).toBe(secret.hint)
      expect(owner.opened).toEqual([oldId, currentId])
    }
    expect(
      (await recordConfig.listDataKeys(tenant)).find(({ id }) => id === oldId)?.retiredAt,
    ).toBeString()
    await expect(
      putConfigValue({ ...other, ...secret, expectedRowVersion: updated!.rowVersion }),
    ).rejects.toThrow('data key is absent or retired')
    await expect(
      putConfigSecret({ ...tenant, ...legacy, expectedRowVersion: older.rowVersion + 1 }),
    ).rejects.toThrow('data key is absent or retired')

    await expect(
      database.query('SELECT * FROM public.record_retire_data_key($1, $2)', [newRecordId(), oldId]),
    ).rejects.toThrow('data key retirement requires the bound space')
    await database.exec('RESET ROLE')
    await database.query(
      "UPDATE membership SET permission='read' WHERE space_id=$1 AND user_id=$2",
      [spaceId, userId],
    )
    await database.exec('SET ROLE record_actor')
    await expect(retireDataKey({ ...tenant, dekId: currentId })).rejects.toThrow(
      'data key retirement requires write permission in the bound space',
    )
  } finally {
    restore()
    await database.close()
  }
}

function context(who: ConfigTenant, dekId: string, rowVersion: number) {
  return {
    spaceId: who.spaceId,
    userId: who.userId,
    keyName: 'fixture/token#live@local',
    environment: 'local',
    dekId,
    rowVersion,
  }
}

async function memberStore(
  who: ConfigTenant,
  currentId: string,
  deks: ReadonlyMap<string, Uint8Array>,
) {
  const app = recordApiTestApp(
    {
      user: { id: who.userId, email: 'member@example.test' },
      activeSpaceId: who.spaceId,
      personalSpaceId: who.spaceId,
      memberships: [
        {
          space_id: who.spaceId,
          slug: 'mirror-test',
          name: 'Mirror test',
          role: 'member',
          permission: 'write',
        },
      ],
    },
    { ...idleSubjectDeps(), ...idleRecordApiDeps() },
    { ...recordConfig, ...typedRecord, recordUrl: who.url },
  )
  const baseUrl = 'https://retirement.example.test'
  const token = 'fixture-token'
  const transport = (input: RequestInfo | URL, init?: RequestInit) =>
    Promise.resolve(app.request(new Request(input, init)))
  const client = configClient({ BOTTEGA_RECORD_API_URL: baseUrl }, transport, token)
  const record = createConfigValueRecordClient({ baseUrl, token, transport })
  const pair = await generateMachineKeyPair()
  const machine = { ...pair, keyId: await machineKeyId(pair.publicKey) }
  const opened: string[] = []
  const open = async ({ row }: { row: ConfigValue }) => {
    opened.push(row.dekId!)
    return new TextDecoder().decode(
      openValue({
        dek: deks.get(row.dekId!)!,
        envelope: Buffer.from(row.envelope!, 'base64url'),
        valueContext: context(who, row.dekId!, row.rowVersion),
      }),
    )
  }
  const finish = async (retry = 'machine config machine revoke') => {
    const current = (await client.listDataKeys({ destinationSpaceId: who.spaceId })).find(
      ({ id }) => id === currentId,
    )!
    const result = await finishRotation(
      {
        client,
        who,
        machine,
        trust: {},
        retry,
        typed: typedRotation(record, open),
      },
      current,
      deks.get(currentId)!,
    )
    return rotationWarnings(result, retry)
  }
  const store = createConfigStore({
    record,
    identity: async () => ({ userId: who.userId, personalSpaceId: who.spaceId }),
    readCredentialPreferences: async () => [],
    crypto: {
      open,
      seal: async ({ value, rowVersion }) => ({
        dekId: currentId,
        hint: 'replacement-fixture-hint',
        envelope: Buffer.from(
          sealValue({
            dek: deks.get(currentId)!,
            plaintext: new TextEncoder().encode(value),
            valueContext: context(who, currentId, rowVersion),
          }),
        ).toString('base64url'),
      }),
    },
    finishAfterSave: (_spaceId, retry) => finish(retry),
  })
  return { finish, store, opened }
}
