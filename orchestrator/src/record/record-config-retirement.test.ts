import { expect, test } from 'bun:test'
import { newRecordId } from '../../../shared/record/schema.ts'
import { createHostedRecordFixture, pgliteSql } from '../../test/fixtures/hosted-record.ts'
import { installRecordPool } from '../../test/fixtures/record-pool-injection.ts'
import { putConfigSecret, retireDataKey } from './record-config.ts'
import { listConfigValues, putConfigValue } from './record-config-value.ts'

test('retirement sees both tables across members while the save sees only the caller’s backlog', async () => {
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
    await database.exec('SET ROLE record_actor')

    const secret = {
      scope: 'user' as const,
      environment: 'local',
      mode: 'live',
      path: 'fixture/token',
      variable: 'FIXTURE_TOKEN',
      type: 'token' as const,
      hint: 'fixture-hint',
      envelope: new Uint8Array([1]),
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
    expect(await retireDataKey({ ...tenant, dekId: oldId })).toEqual({ retired: false, waiting: 2 })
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
    expect(await retireDataKey({ ...tenant, dekId: oldId })).toEqual({ retired: false, waiting: 1 })
    const updated = await putConfigValue({
      ...other,
      ...secret,
      dekId: currentId,
      expectedRowVersion: saved.rowVersion,
    })
    expect(updated.behind).toBe(0)
    expect(await retireDataKey({ ...tenant, dekId: oldId })).toEqual({ retired: true, waiting: 0 })
    await expect(
      putConfigValue({ ...other, ...secret, expectedRowVersion: updated.rowVersion }),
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
})
