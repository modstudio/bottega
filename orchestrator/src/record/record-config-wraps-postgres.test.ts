import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { SQL } from 'bun'
import { newRecordId } from '../../../shared/record/schema.ts'
import { bindTenant } from '../../../shared/record/tenant.ts'
import { migratePostgres } from '../postgres/postgres-migrate.ts'
import { addDataKeyWraps, createDataKey, listDataKeys, retireDataKey } from './record-config.ts'
import { lockWritableDataKey } from './record-config-dek-write.ts'
import { deleteConfigValue, putConfigValue } from './record-config-value.ts'
import { closeRecordPools } from './record-pool.ts'

const url = process.env.BOTTEGA_TEST_RECORD_CONFIG_WRAPS_URL
const setupUrl = process.env.BOTTEGA_TEST_RECORD_CONFIG_WRAPS_SETUP_URL
const realPostgres = url && setupUrl ? describe : describe.skip
const spaceId = newRecordId()
const userId = newRecordId()
const dekId = newRecordId()
const recipientKeyId = 'AAAAAAAAAAAAAAAAAAAAAA'
const senderKeyId = 'BBBBBBBBBBBBBBBBBBBBBB'
const tenant = () => ({ url: url!, spaceId, spaceIds: [spaceId], userId })

afterAll(closeRecordPools)

realPostgres('record config wraps against real Postgres', () => {
  beforeAll(async () => {
    await migratePostgres(setupUrl)
    const sql = new SQL(setupUrl!)
    try {
      await sql.begin(async (tx) => {
        await tx`SELECT set_config('app.space_id', ${spaceId}, true)`
        await tx`SELECT set_config('app.user_id', ${userId}, true)`
        await tx`INSERT INTO space (id,name,slug,created_at) VALUES (${spaceId}::uuid,${`Wrap test ${spaceId}`},${`wrap-test-${spaceId}`},now())`
        await tx`INSERT INTO "user" (id,email,name,email_verified,created_at,updated_at) VALUES (${userId}::uuid,${`wrap-${userId}@example.test`},'Wrap test',true,now(),now())`
        await tx`INSERT INTO membership (id,space_id,user_id,role,permission,config_access,created_at) VALUES (${newRecordId()}::uuid,${spaceId}::uuid,${userId}::uuid,'owner','write',true,now())`
        await tx`
          INSERT INTO machine_public_key
            (id,space_id,user_id,key_id,public_key,label,created_at)
          VALUES
            (${newRecordId()}::uuid,${spaceId}::uuid,${userId}::uuid,${recipientKeyId},${new Uint8Array(32)},'recipient',now()),
            (${newRecordId()}::uuid,${spaceId}::uuid,${userId}::uuid,${senderKeyId},${new Uint8Array(32)},'sender',now())
        `
      })
    } finally {
      await sql.close()
    }
  })

  test('adding the same wrap twice inserts one row', async () => {
    await createDataKey({ ...tenant(), dekId, version: 1, wraps: [] })
    const wrap = {
      recipientKeyId,
      senderKeyId,
      enc: new Uint8Array([1, 2, 3]),
      ciphertext: new Uint8Array([4, 5, 6]),
    }

    expect(await addDataKeyWraps({ ...tenant(), dekId, wraps: [wrap] })).toBe(1)
    expect(await addDataKeyWraps({ ...tenant(), dekId, wraps: [wrap] })).toBe(0)

    const sql = new SQL(url!)
    try {
      await sql.begin(async (tx) => {
        await tx`SELECT set_config('app.space_id', ${spaceId}, true)`
        const rows = await tx`
          SELECT count(*)::int AS count FROM secret_dek_wrap
          WHERE space_id=${spaceId}::uuid AND dek_id=${dekId}::uuid
            AND recipient_key_id=${recipientKeyId} AND sender_key_id=${senderKeyId}
        `
        expect(rows[0]?.count).toBe(1)
      })
    } finally {
      await sql.close()
    }
  })

  test('a write holding the data key lock keeps retirement waiting until the reference commits', async () => {
    const who = tenant()
    const dekId = newRecordId()
    const keys = await listDataKeys(who)
    await createDataKey({ ...who, dekId, version: (keys.at(-1)?.version ?? 0) + 1, wraps: [] })
    const writer = new SQL({ url: url!, max: 1 })
    const retirer = new SQL({ url: url!, max: 1 })
    const value = {
      path: 'fixture/race/token',
      variable: 'FIXTURE_RACE_TOKEN',
      type: 'token' as const,
      mode: 'live',
      environment: 'local',
      scope: 'space' as const,
      dekId,
      hint: 'fixture-hint',
      envelope: new Uint8Array([1]),
      expectedRowVersion: null,
    }
    const [backend] = await retirer`SELECT pg_backend_pid() AS pid`
    let retired: Promise<{ retired: boolean; waiting: number }> | undefined
    try {
      await writer.begin(async (tx) => {
        await bindTenant(tx, who)
        await lockWritableDataKey(tx, spaceId, dekId)
        retired = retirer.begin(async (tx) => {
          await bindTenant(tx, who)
          const [answer] = await tx`
            SELECT retired, waiting::int FROM public.record_retire_data_key(${spaceId}::uuid,${dekId}::uuid)
          `
          return { retired: answer.retired, waiting: answer.waiting }
        })
        await expectRetirementBlocked(tx, backend.pid)
        await tx`
          INSERT INTO config_value
            (id,space_id,path,variable,type,mode,environment,envelope,dek_id,hint,row_version,updated_at)
          VALUES (${newRecordId()}::uuid,${spaceId}::uuid,${value.path},${value.variable},${value.type},
            ${value.mode},${value.environment},${value.envelope},${dekId}::uuid,${value.hint},1,now())
        `
      })
      expect(await retired).toEqual({ retired: false, waiting: 1 })
      await deleteConfigValue({ ...who, ...value, expectedRowVersion: 1 })
      expect(await retireDataKey({ ...who, dekId })).toEqual({ retired: true, waiting: 0 })
      await expect(putConfigValue({ ...who, ...value })).rejects.toThrow(
        'data key is absent or retired',
      )
    } finally {
      await Promise.allSettled([retired, writer.close(), retirer.close()])
    }
  })
})

async function expectRetirementBlocked(tx: SQL, pid: number) {
  const deadline = performance.now() + 1500
  do {
    const [status] =
      await tx`SELECT pg_backend_pid() = ANY(pg_blocking_pids(${pid}::int)) AS blocked`
    if (status.blocked) return
    await Bun.sleep(10)
  } while (performance.now() < deadline)
  throw new Error('retirement never waited for the writing transaction')
}
