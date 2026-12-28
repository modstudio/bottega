import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type ConfigClient, configClient } from '../../../shared/config-client.ts'
import { writeHostedConfigIdentity } from '../../../shared/hosted-config-space.ts'
import { localMachine, openHostedSecretRow } from '../../../shared/hosted-secret-row.ts'
import { machineKeyId } from '../../../shared/machine-key-id.ts'
import { writeMachineKey } from '../../../shared/machine-key-store.ts'
import { writeMachineSigningKey } from '../../../shared/machine-signing-key.ts'
import { newRecordId } from '../../../shared/record/schema.ts'
import {
  generateDataKey,
  generateMachineKeyPair,
  sealValue,
  wrapDataKey,
} from '../../../shared/secret-envelope.ts'
import { decodeTrustLogEntry, trustLogEntryHash } from '../../../shared/trust-log.ts'
import { createHostedRecordFixture, pgliteSql } from '../../test/fixtures/hosted-record.ts'
import { idleRecordApiDeps, idleSubjectDeps } from '../../test/fixtures/record-api.ts'
import { recordApiTestApp } from '../../test/fixtures/record-api-app.ts'
import { installRecordPool } from '../../test/fixtures/record-pool-injection.ts'
import * as recordConfig from '../record/record-config.ts'
import {
  deleteMachineCredential,
  listMachineCredentials,
  machineCredentialName,
} from '../record/record-machine-credentials.ts'
import { listMachineKeys } from '../record/record-machine-key-registration.ts'
import {
  appendMachineTrustLogEntry,
  readMachineTrustLog,
} from '../record/record-machine-trust-log.ts'
import {
  machineRevokeTrustLogFixture,
  trustLogFixtureSigningKey,
} from './config-service-trust-log.fixture.ts'
import { machineRevoke } from './machine-identity.ts'

function restoreEnvironment(previous: Record<string, string | undefined>): void {
  for (const [name, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
}

const scenarios = [
  { name: 'leaves the other space intact and re-seals the target legacy secret', stop: null },
  { name: 'refuses without a current data-key wrap before making any write', stop: 'missing-wrap' },
  { name: 'resumes an interrupted re-seal in the target space only', stop: 'reseal' },
] as const

type RevokeScenario = (typeof scenarios)[number]
type RecordCall = { path: string; method: string; space: string | null }

test.each(scenarios)('named-space revoke $name', async ({ stop }) => {
  const first = newRecordId()
  const target = newRecordId()
  const userId = newRecordId()
  const database = await createHostedRecordFixture({ spaceId: first, userId })
  const url = 'postgres://machine-revoke.test/record'
  const restore = installRecordPool(url, pgliteSql(database))
  const root = mkdtempSync(join(tmpdir(), 'named-revoke-'))
  const previous = {
    BOTTEGA_CONFIG_HOME: process.env.BOTTEGA_CONFIG_HOME,
    BOTTEGA_KEYSTORE: process.env.BOTTEGA_KEYSTORE,
  }
  process.env.BOTTEGA_CONFIG_HOME = root
  process.env.BOTTEGA_KEYSTORE = 'file'
  try {
    const local = await generateMachineKeyPair()
    const retired = await generateMachineKeyPair()
    const localId = await machineKeyId(local.publicKey)
    const retiredId = await machineKeyId(retired.publicKey)
    const signing = trustLogFixtureSigningKey(31)
    writeMachineKey(local)
    writeMachineSigningKey(signing, process.env)
    writeHostedConfigIdentity({ spaceId: first, userId })

    await database.exec('RESET ROLE')
    await database.query(
      "INSERT INTO space (id,name,slug,created_at) VALUES ($1,'Target','target',now())",
      [target],
    )
    await database.query(
      "INSERT INTO membership (id,space_id,user_id,role,permission,config_access,created_at) VALUES ($1,$2,$3,'owner','write',true,now())",
      [newRecordId(), target, userId],
    )
    await database.query('UPDATE membership SET config_access=true WHERE user_id=$1', [userId])
    for (const spaceId of [first, target]) {
      for (const [keyId, publicKey] of [
        [localId, local.publicKey],
        [retiredId, retired.publicKey],
      ]) {
        await database.query(
          "INSERT INTO machine_public_key (id,space_id,user_id,key_id,public_key,label,created_at) VALUES ($1,$2,$3,$4,$5,'fixture',now())",
          [newRecordId(), spaceId, userId, keyId, publicKey],
        )
      }
      await database.query(
        "INSERT INTO apikey (id,name,reference_id,key,metadata,created_at,updated_at) VALUES ($1,$2,$3,'fixture-hash',$4,now(),now())",
        [newRecordId(), machineCredentialName(retiredId), userId, JSON.stringify({ spaceId })],
      )
    }
    await database.exec('SET ROLE record_actor')
    const original = new Map<string, string>()
    for (const spaceId of [first, target]) {
      const tenant = { url, userId, spaceId, spaceIds: [first, target] }
      const entries = machineRevokeTrustLogFixture(
        true,
        spaceId,
        [localId, local.publicKey, signing.publicKey, 'current'],
        [retiredId, retired.publicKey, trustLogFixtureSigningKey(32).publicKey, 'retiring'],
        signing.privateKey,
      )
      let expectedHead: Uint8Array | null = null
      for (const entry of entries) {
        await appendMachineTrustLogEntry({ ...tenant, expectedHead, entry })
        expectedHead = trustLogEntryHash(entry)
      }
      const dekId = newRecordId()
      const dek = generateDataKey()
      const noLocalWrap = spaceId === target && stop === 'missing-wrap'
      const wrap = await wrapDataKey({
        dek,
        wrapContext: { spaceId, dekId, dekVersion: 1 },
        senderPrivateKey: local.privateKey,
        senderPublicKey: local.publicKey,
        recipientPublicKey: noLocalWrap ? retired.publicKey : local.publicKey,
      })
      await recordConfig.createDataKey({
        ...tenant,
        dekId,
        version: 1,
        wraps: [
          { recipientKeyId: noLocalWrap ? retiredId : localId, senderKeyId: localId, ...wrap },
        ],
      })
      await recordConfig.putConfigSecret({
        ...tenant,
        key: 'TOKEN',
        scope: 'space',
        environment: 'default',
        dekId,
        expectedRowVersion: null,
        envelope: sealValue({
          dek,
          plaintext: new TextEncoder().encode(spaceId),
          valueContext: {
            spaceId,
            userId: null,
            keyName: 'TOKEN',
            environment: 'default',
            dekId,
            rowVersion: 1,
          },
        }),
      })
      original.set(spaceId, dekId)
    }
    const asAuth = async <T>(work: () => Promise<T>) => {
      await database.exec('SET ROLE record_auth')
      try {
        return await work()
      } finally {
        await database.exec('SET ROLE record_actor')
      }
    }
    const app = recordApiTestApp(
      {
        user: { id: userId, email: 'mirror@example.test' },
        activeSpaceId: first,
        personalSpaceId: first,
        memberships: [
          [first, 'mirror-test'],
          [target, 'target'],
        ].map(([spaceId, slug]) => ({
          space_id: spaceId!,
          slug: slug!,
          name: slug!,
          role: 'owner',
          permission: 'write',
        })),
      },
      { ...idleSubjectDeps(), ...idleRecordApiDeps() },
      {
        ...recordConfig,
        recordUrl: url,
        listMachineKeys,
        appendMachineTrustLogEntry,
        readMachineTrustLog,
        listMachineCredentials: (_headers: Headers, space: string) =>
          asAuth(() => listMachineCredentials(url, space)),
        deleteMachineCredential: (_headers: Headers, space: string, key: string) =>
          asAuth(() => deleteMachineCredential(url, space, key)),
      },
    )
    const calls: RecordCall[] = []
    let interruptReseal = stop === 'reseal'
    const client = configClient(
      { BOTTEGA_RECORD_API_URL: 'https://revoke.example.test' },
      async (input, init) => {
        const request = new Request(input, init)
        const path = new URL(request.url).pathname
        calls.push({
          path,
          method: request.method,
          space: request.headers.get('x-record-space'),
        })
        if (interruptReseal && request.method === 'PUT' && path === '/v1/config/secrets/TOKEN') {
          interruptReseal = false
          return Response.json({ error: 'fixture interrupted the re-seal' }, { status: 500 })
        }
        return app.request(request)
      },
      'fixture-token',
    )
    await verifyNamedRevoke({ client, calls, stop, first, target, localId, retiredId, original })
  } finally {
    restoreEnvironment(previous)
    restore()
    await database.close()
    rmSync(root, { recursive: true, force: true })
  }
})

async function verifyNamedRevoke(input: {
  client: ConfigClient
  calls: RecordCall[]
  stop: RevokeScenario['stop']
  first: string
  target: string
  localId: string
  retiredId: string
  original: ReadonlyMap<string, string>
}): Promise<void> {
  const { client, calls, stop, first, target, localId, retiredId, original } = input
  const firstDestination = { destinationSpaceId: first }
  const targetDestination = { destinationSpaceId: target }
  const firstLog = await client.readTrustLog(firstDestination)
  calls.length = 0
  if (stop === 'missing-wrap') {
    await expect(machineRevoke(retiredId, client, 'target')).rejects.toThrow(
      'this machine has no data-key wrap in record space target',
    )
    expect(calls.filter(({ method }) => method !== 'GET')).toEqual([])
    return
  }
  if (stop === 'reseal') {
    await expect(machineRevoke(retiredId, client, 'target')).rejects.toThrow(
      'fixture interrupted the re-seal',
    )
    const keys = await client.listMachineKeys(targetDestination)
    expect(keys.find(({ keyId }) => keyId === retiredId)?.revokedAt).toBeString()
    const pending = await client.getSecret('TOKEN', 'space', 'default', targetDestination)
    expect(pending.dekId).toBe(original.get(target)!)
    expect(pending.rowVersion).toBe(1)
    expect((await client.currentDataKey(localId, targetDestination)).version).toBe(2)
  }
  expect(await machineRevoke(retiredId, client, 'target')).toEqual({
    resealed: ['space:default:TOKEN'],
    credentialDeleted: stop !== 'reseal',
  })
  const destinationCalls = calls.filter(({ path }) => path !== '/v1/whoami')
  expect(destinationCalls.every(({ space }) => space === target)).toBeTrue()
  expect(destinationCalls.filter(({ method }) => method !== 'GET').map(({ path }) => path)).toEqual(
    [
      '/v1/config/trust-log',
      `/v1/config/machine-keys/${retiredId}/revoke`,
      `/v1/config/machine-credentials/${retiredId}`,
      '/v1/config/data-keys',
      '/v1/config/secrets/TOKEN',
      ...(stop === 'reseal'
        ? [`/v1/config/machine-credentials/${retiredId}`, '/v1/config/secrets/TOKEN']
        : []),
      `/v1/config/data-keys/${original.get(target)}/retire`,
    ],
  )
  expect(
    (await client.listMachineKeys(firstDestination)).find(({ keyId }) => keyId === retiredId)
      ?.revokedAt,
  ).toBeNull()
  expect(
    (await client.listMachineKeys(targetDestination)).find(({ keyId }) => keyId === retiredId)
      ?.revokedAt,
  ).toBeString()
  expect(await client.readTrustLog(firstDestination)).toEqual(firstLog)
  expect(decodeTrustLogEntry((await client.readTrustLog(targetDestination)).at(-1)!).body).toEqual({
    kind: 'revoke',
    keyId: retiredId,
  })
  expect(
    (await client.listMachineCredentials(firstDestination)).map(({ machineId }) => machineId),
  ).toEqual([retiredId])
  expect(await client.listMachineCredentials(targetDestination)).toEqual([])
  for (const destination of [firstDestination, targetDestination]) {
    const spaceId = destination.destinationSpaceId
    const row = await client.getSecret('TOKEN', 'space', 'default', destination)
    const current = await client.currentDataKey(localId, destination)
    expect(row.dekId).toBe(current.id)
    expect(row.rowVersion).toBe(spaceId === first ? 1 : 2)
    expect(current.version).toBe(spaceId === first ? 1 : 2)
    if (spaceId === first) expect(row.dekId).toBe(original.get(first)!)
    expect(
      new TextDecoder().decode(
        await openHostedSecretRow(client, row, destination, await localMachine()),
      ),
    ).toBe(spaceId)
  }
}
