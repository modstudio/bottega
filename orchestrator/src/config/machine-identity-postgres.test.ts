import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type ConfigClient, configClient } from '../../../shared/config-client.ts'
import { createHostedConfigValueOpener } from '../../../shared/config-store-read.ts'
import {
  readHostedConfigIdentity,
  writeHostedConfigIdentity,
} from '../../../shared/hosted-config-space.ts'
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
import { pinTrustedMachine, readTrustList } from '../../../shared/trust-list.ts'
import { decodeTrustLogEntry, trustLogEntryHash } from '../../../shared/trust-log.ts'
import { createHostedRecordFixture, pgliteSql } from '../../test/fixtures/hosted-record.ts'
import { idleRecordApiDeps, idleSubjectDeps } from '../../test/fixtures/record-api.ts'
import { recordApiTestApp } from '../../test/fixtures/record-api-app.ts'
import { installRecordPool } from '../../test/fixtures/record-pool-injection.ts'
import { createConfigValueRecordClient } from '../config-store/record-client.ts'
import { createConfigStore, createHostedConfigStoreCrypto } from '../config-store/service.ts'
import { type TypedRotation, typedRotation } from '../config-store/typed-rotation.ts'
import * as recordConfig from '../record/record-config.ts'
import * as typedRecord from '../record/record-config-value.ts'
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
import { machineRevoke, machineTrust } from './machine-identity.ts'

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
  { name: 're-seals on approval after a revocation', stop: 'approve' },
  { name: 're-seals on trust after a revocation outside the home and active space', stop: 'trust' },
  {
    name: 'wraps the first data key for a machine trusted before the first write',
    stop: 'first-write',
  },
  { name: 'rechecks a write that lands during retirement', stop: 'late-write' },
  { name: 'keeps the concurrent change when a re-seal conflicts', stop: 'conflict' },
  { name: 'retries after an interruption between typed rows', stop: 'typed-interrupt' },
  { name: 'repairs a typed row on an already retired data key', stop: 'already-retired' },
] as const

type RevokeScenario = (typeof scenarios)[number]
type RecordCall = { path: string; method: string; space: string | null }

let root: string
let previous: Record<string, string | undefined>
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'named-machine-identity-'))
  previous = {
    BOTTEGA_CONFIG_HOME: process.env.BOTTEGA_CONFIG_HOME,
    BOTTEGA_KEYSTORE: process.env.BOTTEGA_KEYSTORE,
  }
  process.env.BOTTEGA_CONFIG_HOME = root
  process.env.BOTTEGA_KEYSTORE = 'file'
})
afterEach(() => {
  restoreEnvironment(previous)
  rmSync(root, { recursive: true, force: true })
})

test.each(scenarios)('named-space machine identity $name', async ({ stop }) => {
  const first = newRecordId()
  const target = newRecordId()
  const userId = newRecordId()
  const database = await createHostedRecordFixture({ spaceId: first, userId })
  const url = 'postgres://machine-revoke.test/record'
  const restore = installRecordPool(url, pgliteSql(database))
  try {
    const local = await generateMachineKeyPair()
    const retired = await generateMachineKeyPair()
    const localId = await machineKeyId(local.publicKey)
    const retiredId = await machineKeyId(retired.publicKey)
    const targetSpace = stop === 'approve' ? first : target
    const signing = trustLogFixtureSigningKey(31)
    writeMachineKey(local)
    writeMachineSigningKey(signing, process.env)
    writeHostedConfigIdentity({ spaceId: first, userId })
    if (stop === 'first-write') await pinTrustedMachine(localId, local.publicKey, 'current')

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
    if (stop === 'approve') {
      const revoked = await generateMachineKeyPair()
      await database.query(
        "INSERT INTO machine_public_key (id,space_id,user_id,key_id,public_key,label,created_at,revoked_at) VALUES ($1,$2,$3,$4,$5,'revoked',now(),now()+interval '1 day')",
        [
          newRecordId(),
          targetSpace,
          userId,
          await machineKeyId(revoked.publicKey),
          revoked.publicKey,
        ],
      )
    }
    const revoked = stop === 'trust' ? await generateMachineKeyPair() : undefined
    const revokedId = revoked && (await machineKeyId(revoked.publicKey))
    if (revoked) {
      await database.query(
        "INSERT INTO machine_public_key (id,space_id,user_id,key_id,public_key,label,created_at) VALUES ($1,$2,$3,$4,$5,'revoking',now())",
        [newRecordId(), target, userId, revokedId, revoked.publicKey],
      )
    }
    if (stop === 'already-retired')
      await database.query(
        `UPDATE machine_public_key SET revoked_at=now() - interval '1 day' WHERE key_id=$1 AND space_id=$2`,
        [retiredId, target],
      )
    await database.exec('SET ROLE record_actor')
    const seeded = await seedSpaceKeys({
      url,
      userId,
      first,
      target,
      targetSpace,
      stop,
      local,
      localId,
      retired,
      retiredId,
      signing,
    })
    const { original } = seeded
    let insertLate = seeded.insertLate
    if (revokedId) {
      await database.exec('RESET ROLE')
      await database.query(
        "UPDATE secret_dek SET created_at=now() - interval '1 day' WHERE id=$1",
        [original.get(target)],
      )
      await database.exec('SET ROLE record_actor')
    }
    if (stop === 'already-retired') {
      await recordConfig.tenant({ url, userId, spaceId: target }, async (tx) => {
        await tx`UPDATE secret_dek SET retired_at=now() WHERE id=${original.get(target)!}::uuid`
      })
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
        ...typedRecord,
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
        if (path.endsWith('/retire') && insertLate) {
          await insertLate()
          insertLate = undefined
        }
        if (interruptReseal && request.method === 'PUT' && path === '/v1/config/secrets/TOKEN') {
          interruptReseal = false
          return Response.json({ error: 'fixture interrupted the re-seal' }, { status: 500 })
        }
        return app.request(request)
      },
      'fixture-token',
    )
    const verification = {
      stop,
      client,
      calls,
      first,
      target,
      targetSpace,
      localId,
      retiredId,
      original,
      publicKey: Buffer.from(retired.publicKey).toString('base64url'),
      request: (request) => Promise.resolve(app.request(request)),
    } satisfies Parameters<typeof verifyTypedRotation>[0]
    const recipient = { ...retired, keyId: retiredId }
    if (revokedId) await verifyNamedTrust(verification, recipient, revokedId)
    else if (stop === 'first-write') await verifyFirstWrite(verification, recipient, userId)
    else await verifyTypedRotation(verification)
  } finally {
    restore()
    await database.close()
  }
})

async function seedSpaceKeys(input: {
  url: string
  userId: string
  first: string
  target: string
  targetSpace: string
  stop: RevokeScenario['stop']
  local: Awaited<ReturnType<typeof generateMachineKeyPair>>
  localId: string
  retired: Awaited<ReturnType<typeof generateMachineKeyPair>>
  retiredId: string
  signing: ReturnType<typeof trustLogFixtureSigningKey>
}) {
  const {
    url,
    userId,
    first,
    target,
    targetSpace,
    stop,
    local,
    localId,
    retired,
    retiredId,
    signing,
  } = input
  let insertLate: (() => Promise<unknown>) | undefined
  const original = new Map<string, string>()
  for (const spaceId of [first, target]) {
    if (spaceId === target && stop === 'first-write') continue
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
    const noLocalWrap = spaceId === target && stop === 'missing-wrap'
    const { dekId, dek } = await seedDataKey(
      tenant,
      1,
      local,
      localId,
      noLocalWrap ? retired.publicKey : local.publicKey,
      noLocalWrap ? retiredId : localId,
    )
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
    if (spaceId === targetSpace)
      insertLate = await seedTargetKeys(tenant, dekId, dek, stop, local, localId)
    original.set(spaceId, dekId)
  }
  return { original, insertLate }
}

async function seedTargetKeys(
  tenant: recordConfig.ConfigTenant,
  dekId: string,
  dek: Uint8Array,
  stop: RevokeScenario['stop'],
  local: Awaited<ReturnType<typeof generateMachineKeyPair>>,
  localId: string,
) {
  await seedTyped(tenant, dekId, dek, 'fixture/token', 'user')
  await seedTyped(tenant, dekId, dek, 'fixture/token', 'space')
  if (stop === 'already-retired')
    await seedDataKey(tenant, 2, local, localId, local.publicKey, localId)
  if (stop === 'late-write')
    return () => seedTyped(tenant, dekId, dek, 'fixture/late/token', 'space')
}

async function seedDataKey(
  tenant: recordConfig.ConfigTenant,
  version: number,
  sender: Awaited<ReturnType<typeof generateMachineKeyPair>>,
  senderKeyId: string,
  recipientPublicKey: Uint8Array,
  recipientKeyId: string,
) {
  const dekId = newRecordId()
  const dek = generateDataKey()
  const wrap = await wrapDataKey({
    dek,
    wrapContext: { spaceId: tenant.spaceId, dekId, dekVersion: version },
    senderPrivateKey: sender.privateKey,
    senderPublicKey: sender.publicKey,
    recipientPublicKey,
  })
  await recordConfig.createDataKey({
    ...tenant,
    dekId,
    version,
    wraps: [{ recipientKeyId, senderKeyId, ...wrap }],
  })
  return { dek, dekId }
}

async function seedTyped(
  tenant: recordConfig.ConfigTenant,
  dekId: string,
  dek: Uint8Array,
  path: string,
  scope: 'user' | 'space',
) {
  return typedRecord.putConfigValue({
    ...tenant,
    scope,
    path,
    variable: path.replaceAll('/', '_').toUpperCase(),
    type: 'token',
    environment: 'local',
    mode: 'live',
    dekId,
    hint: 'fixture-hint',
    expectedRowVersion: null,
    reachSpaceIds: scope === 'user' ? [tenant.spaceId] : null,
    envelope: sealValue({
      dek,
      plaintext: new TextEncoder().encode(scope),
      valueContext: {
        spaceId: tenant.spaceId,
        userId: scope === 'user' ? tenant.userId : null,
        keyName: `${path}#live@local`,
        environment: 'local',
        dekId,
        rowVersion: 1,
      },
    }),
  })
}

function typedTransport(
  stop: RevokeScenario['stop'],
  request: (request: Request) => Promise<Response>,
) {
  let writes = 0
  return async (input: RequestInfo | URL, init?: RequestInit) => {
    const incoming = new Request(input, init)
    if (incoming.method !== 'PUT') return request(incoming)
    writes++
    if (stop === 'typed-interrupt' && writes === 2)
      return Response.json({ error: 'typed write interrupted' }, { status: 500 })
    if (stop === 'conflict' && writes === 1) {
      const competing = (await incoming.clone().json()) as Record<string, unknown>
      expect(competing.expectedRowId).toBeString()
      const write = await request(
        new Request(incoming, {
          body: JSON.stringify({ ...competing, hint: 'concurrent-hint' }),
        }),
      )
      expect(write.status).toBe(200)
    }
    return request(incoming)
  }
}

type Machine = Awaited<ReturnType<typeof localMachine>>

function valuesFor(request: (request: Request) => Promise<Response>) {
  return createConfigValueRecordClient({
    baseUrl: 'https://revoke.example.test',
    token: 'fixture-token',
    transport: (input, init) => request(new Request(input, init)),
  })
}

async function verifyNamedTrust(
  {
    client,
    target,
    localId,
    retiredId,
    publicKey,
    request,
  }: Parameters<typeof verifyTypedRotation>[0],
  recipient: Machine,
  revokedId: string,
) {
  const selected = { spaceId: target, slug: 'target' }
  const destination = { destinationSpaceId: target }
  const values = valuesFor(request)
  const typed = typedRotation(values, createHostedConfigValueOpener(client))
  const trust = () =>
    machineTrust(retiredId, publicKey, 'recipient', selected, client, process.env, typed)
  const before = await client.currentDataKey(localId, destination)
  await client.revokeMachineKey(revokedId, destination)
  expect(await trust()).toEqual({
    added: 1,
    warnings: [],
  })
  const current = await client.currentDataKey(retiredId, destination)
  expect(current.version).toBe(before.version + 1)
  expect(current.wraps).toHaveLength(1)
  const row = await client.getSecret('TOKEN', 'space', 'default', destination)
  expect(row).toMatchObject({ dekId: current.id, rowVersion: 2 })
  expect(
    new TextDecoder().decode(await openHostedSecretRow(client, row, destination, recipient)),
  ).toBe(target)

  const env = { ...process.env, BOTTEGA_CONFIG_HOME: join(root, 'recipient') }
  writeMachineKey(recipient, env)
  writeHostedConfigIdentity(readHostedConfigIdentity()!, env)
  const open = createHostedConfigValueOpener(client, env)
  for (const scope of ['user', 'space'] as const) {
    const row = await values.get(
      { path: 'fixture/token', scope, mode: 'live', environment: 'local', projectId: null },
      destination,
    )
    expect(row).toMatchObject({ dekId: current.id, rowVersion: 2 })
    expect(await open({ row, spaceId: target })).toBe(scope)
  }
  const pinned = await readTrustList()
  expect(await trust()).toEqual({
    added: 0,
    warnings: [],
  })
  expect(await readTrustList()).toEqual(pinned)
  expect(await client.currentDataKey(retiredId, destination)).toEqual(current)
  expect((await client.listDataKeys(destination)).map(({ version }) => version).sort()).toEqual([
    before.version,
    current.version,
  ])
}

async function verifyFirstWrite(
  { client, target, retiredId, publicKey, request }: Parameters<typeof verifyTypedRotation>[0],
  recipient: Machine,
  userId: string,
) {
  const destination = { destinationSpaceId: target }
  expect(
    await machineTrust(
      retiredId,
      publicKey,
      'recipient',
      { spaceId: target, slug: 'target' },
      client,
    ),
  ).toEqual({ added: 1, warnings: [] })
  expect(await client.listDataKeys(destination)).toEqual([])

  const record = valuesFor(request)
  const store = createConfigStore({
    record,
    crypto: createHostedConfigStoreCrypto(client),
    identity: async () => ({ userId, personalSpaceId: null }),
    readCredentialPreferences: async () => [],
  })
  const saved = await store.setConfig({
    path: 'fixture/token',
    type: 'token',
    value: 'first-write',
    project: { id: null, spaceId: target, destinationSpaceId: target },
    scope: 'shared',
  })
  const key = await client.currentDataKey(recipient.keyId, destination)
  expect(key.version).toBe(1)
  expect(key.id).toBe(saved.dekId!)
  expect(key.wraps).toHaveLength(1)
  expect(key.wraps[0]?.recipientKeyId).toBe(recipient.keyId)
}

async function verifyTypedRotation(input: {
  stop: RevokeScenario['stop']
  client: ConfigClient
  calls: RecordCall[]
  first: string
  target: string
  targetSpace: string
  localId: string
  retiredId: string
  original: ReadonlyMap<string, string>
  publicKey: string
  request: (request: Request) => Promise<Response>
}) {
  const { stop, client, calls, first, target, localId, retiredId, original, publicKey, request } =
    input
  const values = createConfigValueRecordClient({
    baseUrl: 'https://revoke.example.test',
    token: 'fixture-token',
    transport: typedTransport(stop, request),
  })
  const open = createHostedConfigValueOpener(client)
  const typed = typedRotation(values, open)
  if (stop === 'approve') {
    expect(
      await machineTrust(
        retiredId,
        publicKey,
        'recipient',
        { spaceId: first, slug: 'mirror-test' },
        client,
        process.env,
        typed,
      ),
    ).toEqual({ added: 1, warnings: [] })
    const current = await client.currentDataKey(retiredId, { destinationSpaceId: first })
    expect(current.version).toBe(2)
    expect(current.wraps).toHaveLength(1)
  } else if (stop === 'late-write') {
    const result = await machineRevoke(retiredId, client, 'target', typed)
    expect(result.resealed).toContain('space:local:fixture/late/token#live')
    expect(result.warnings).toBeUndefined()
  } else if (stop === 'already-retired') {
    const destination = { destinationSpaceId: target }
    const before = await client.currentDataKey(localId, destination)
    const result = await machineRevoke(retiredId, client, 'target', typed)
    expect(result.resealed).toContain('user:local:fixture/token#live')
    expect((await client.currentDataKey(localId, destination)).id).toBe(before.id)
    expect((await machineRevoke(retiredId, client, 'target', typed)).resealed).toEqual([])
  } else if (stop === 'conflict' || stop === 'typed-interrupt') {
    if (stop === 'typed-interrupt') {
      await expect(machineRevoke(retiredId, client, 'target', typed)).rejects.toThrow(
        'typed write interrupted',
      )
      const rows = await values.list({}, { destinationSpaceId: target })
      expect(rows.map(({ rowVersion }) => rowVersion).sort()).toEqual([1, 2])
      expect((await client.listDataKeys({ destinationSpaceId: target }))[0]?.retiredAt).toBeNull()
    }
    await machineRevoke(retiredId, client, 'target', typed)
  } else {
    await verifyNamedRevoke({
      client,
      calls,
      stop,
      first,
      target,
      localId,
      retiredId,
      original,
      typed,
    })
  }
  if (stop !== 'missing-wrap') await verifyRotatedRows(input, values, open)
}

async function verifyRotatedRows(
  { client, localId, targetSpace, stop, original }: Parameters<typeof verifyTypedRotation>[0],
  values: ReturnType<typeof createConfigValueRecordClient>,
  open: ReturnType<typeof createHostedConfigValueOpener>,
) {
  const destination = { destinationSpaceId: targetSpace }
  const current = await client.currentDataKey(localId, destination)
  const rows = await values.list({}, destination)
  expect(rows).toHaveLength(stop === 'late-write' ? 3 : 2)
  expect(
    (await client.listDataKeys(destination)).find(({ id }) => id === original.get(targetSpace))
      ?.retiredAt,
  ).toBeString()
  for (const row of rows) {
    expect(row).toMatchObject({
      dekId: current.id,
      rowVersion: 2,
      hint: stop === 'conflict' && row.scope === 'user' ? 'concurrent-hint' : 'fixture-hint',
      mode: 'live',
      reachSpaceIds: row.scope === 'user' ? [targetSpace] : null,
    })
    expect(await open({ row: await values.get(row, destination), spaceId: targetSpace })).toBe(
      row.scope,
    )
  }
}

async function verifyNamedRevoke(input: {
  client: ConfigClient
  calls: RecordCall[]
  stop: RevokeScenario['stop']
  first: string
  target: string
  localId: string
  retiredId: string
  original: ReadonlyMap<string, string>
  typed: TypedRotation
}): Promise<void> {
  const { client, calls, stop, first, target, localId, retiredId, original, typed } = input
  const firstDestination = { destinationSpaceId: first }
  const targetDestination = { destinationSpaceId: target }
  const firstLog = await client.readTrustLog(firstDestination)
  calls.length = 0
  if (stop === 'missing-wrap') {
    await expect(machineRevoke(retiredId, client, 'target', typed)).rejects.toThrow(
      'this machine has no data-key wrap in record space target',
    )
    expect(calls.filter(({ method }) => method !== 'GET')).toEqual([])
    return
  }
  if (stop === 'reseal') {
    await expect(machineRevoke(retiredId, client, 'target', typed)).rejects.toThrow(
      'fixture interrupted the re-seal',
    )
    const keys = await client.listMachineKeys(targetDestination)
    expect(keys.find(({ keyId }) => keyId === retiredId)?.revokedAt).toBeString()
    const pending = await client.getSecret('TOKEN', 'space', 'default', targetDestination)
    expect(pending.dekId).toBe(original.get(target)!)
    expect(pending.rowVersion).toBe(1)
    expect((await client.currentDataKey(localId, targetDestination)).version).toBe(2)
  }
  expect(await machineRevoke(retiredId, client, 'target', typed)).toEqual({
    resealed: [
      'space:default:TOKEN',
      'user:local:fixture/token#live',
      'space:local:fixture/token#live',
    ],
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
