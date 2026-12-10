import { afterEach, beforeEach, expect, mock, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  type ConfigClient,
  ConfigClientError,
  type ConfigWriteDestination,
  configClient,
} from '../../../shared/config-client.ts'
import { writeHostedConfigIdentity } from '../../../shared/hosted-config-space.ts'
import { machineKeyId } from '../../../shared/machine-key-id.ts'
import { writeMachineKey } from '../../../shared/machine-key-store.ts'
import {
  generateDataKey,
  generateMachineKeyPair,
  sealValue,
  wrapDataKey,
} from '../../../shared/secret-envelope.ts'
import { pinTrustedMachine } from '../../../shared/trust-list.ts'
import {
  accountCredentialBinding,
  type CredentialAddress,
  deleteCredential,
  operatorProjectCredentialAddress,
  parseCredentialReach,
  projectCredentialAddress,
  projectHasCredential,
  resolveCredentialValue,
  resolveProjectOperatorCredential,
  setCredential,
} from './credential-service.ts'

test('credential reach parses all and ordered unique member space slugs', async () => {
  const client = {
    whoami: async () => ({
      user: { id: 'user-a' },
      activeSpaceId: 'space-a',
      memberships: [
        { space_id: 'space-a', slug: 'alpha', permission: 'write' },
        { space_id: 'space-b', slug: 'beta', permission: 'write' },
      ],
    }),
  } as ConfigClient
  expect(await parseCredentialReach('all', client)).toBeNull()
  expect(await parseCredentialReach('beta,alpha,beta', client)).toEqual(['space-b', 'space-a'])
  await expect(parseCredentialReach('missing', client)).rejects.toThrow(
    'unknown reach space missing; choose one of: alpha, beta',
  )
  await expect(parseCredentialReach(',', client)).rejects.toThrow(
    'reach must be all or a comma-separated space slug list',
  )
})

test('project credential address matches credential resolve project defaults', async () => {
  const projectId = crypto.randomUUID()
  const spaceId = crypto.randomUUID()
  const target = await projectCredentialAddress(
    { name: 'starship', recordId: projectId, settings: { space: 'team' } },
    'openrouter',
    {
      whoami: async () => ({
        user: { id: crypto.randomUUID() },
        activeSpaceId: spaceId,
        memberships: [{ space_id: spaceId, slug: 'team', permission: 'write' }],
      }),
    } as ConfigClient,
  )
  expect(target).toEqual({
    provider: 'openrouter',
    name: null,
    type: 'api-key',
    mode: 'default',
    environment: 'local',
    payer: 'personal',
    projectId,
    projectName: 'starship',
    spaceName: 'team',
    destinationSpaceId: spaceId,
  })
})

test('project credential address refuses missing record identity with project push remedy', async () => {
  await expect(
    projectCredentialAddress({ name: 'starship', recordId: null, settings: {} }, 'openrouter'),
  ).rejects.toThrow(`${PLATFORM_SLUG} project push`)
})

test('account credential binding selects the caller personal space', async () => {
  expect(
    await accountCredentialBinding({
      whoami: async () => ({
        user: { id: 'user-a' },
        activeSpaceId: 'space-a',
        personalSpaceId: 'personal-space-a',
        memberships: [{ space_id: 'personal-space-a', slug: 'personal', permission: 'write' }],
      }),
    } as ConfigClient),
  ).toEqual({
    projectId: null,
    projectName: undefined,
    spaceName: 'personal',
    destinationSpaceId: 'personal-space-a',
  })
})

let root: string
let previousConfigHome: string | undefined
let previousKeystore: string | undefined
let pair: Awaited<ReturnType<typeof generateMachineKeyPair>>

beforeEach(async () => {
  previousConfigHome = process.env.BOTTEGA_CONFIG_HOME
  previousKeystore = process.env.BOTTEGA_KEYSTORE
  root = mkdtempSync(join(tmpdir(), 'credential-service-'))
  process.env.BOTTEGA_CONFIG_HOME = root
  process.env.BOTTEGA_KEYSTORE = 'file'
  pair = await generateMachineKeyPair()
  writeMachineKey(pair)
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
  if (previousConfigHome === undefined) delete process.env.BOTTEGA_CONFIG_HOME
  else process.env.BOTTEGA_CONFIG_HOME = previousConfigHome
  if (previousKeystore === undefined) delete process.env.BOTTEGA_KEYSTORE
  else process.env.BOTTEGA_KEYSTORE = previousKeystore
})

const address: CredentialAddress = {
  provider: 'openrouter',
  name: null,
  type: 'api-key',
  mode: 'default',
  environment: 'local',
  payer: 'personal',
  projectId: '01990000-0000-7000-8000-000000000001',
  projectName: 'alpha',
  spaceName: 'studio',
  destinationSpaceId: '01990000-0000-7000-8000-000000000002',
}

const project = {
  name: 'alpha',
  recordId: '01990000-0000-7000-8000-000000000001',
  settings: { space: 'studio' },
}
const identity = { provider: address.provider, name: address.name, type: address.type }

function metadataRow(
  projectId: string | null,
  name: string | null = address.name,
  type: string = address.type,
) {
  return {
    key: `row-${projectId ?? 'space'}-${name ?? 'unnamed'}-${type}`,
    scope: 'user' as const,
    projectId,
    environment: address.environment,
    provider: address.provider,
    name,
    type,
    hint: '4 characters',
    mode: address.mode,
    dekId: '01990000-0000-7000-8000-000000000004',
    rowVersion: 1,
    updatedAt: '2026-11-08T00:00:00.000Z',
  }
}

function metadataClient(rows: ReturnType<typeof metadataRow>[]): ConfigClient {
  return {
    whoami: async () => ({
      user: { id: '01990000-0000-7000-8000-000000000003' },
      activeSpaceId: address.destinationSpaceId,
      memberships: [
        { space_id: address.destinationSpaceId, slug: address.spaceName, permission: 'write' },
      ],
    }),
    listSecrets: async () => rows,
    readCredentialPreferences: async () => [],
    getSecret: async () => {
      throw new Error('metadata observation must not open a credential value')
    },
    getDataKey: async () => {
      throw new Error('metadata observation must not open a credential value')
    },
  } as unknown as ConfigClient
}

test('operator identity replaces identity fields and retains project binding fields', () => {
  expect(
    operatorProjectCredentialAddress(address, {
      provider: 'fly',
      name: 'metrics',
      type: 'token',
    }),
  ).toEqual({
    ...address,
    provider: 'fly',
    name: 'metrics',
    type: 'token',
  })
})

test('set credential names machine registration when the space has no data key', async () => {
  const transport = mock(async (input: RequestInfo | URL) => {
    expect(String(input)).toMatch(
      /^https:\/\/record\.test\/v1\/config\/data-keys\/current\?recipientKeyId=.+$/,
    )
    return Response.json({ error: 'missing' }, { status: 404 })
  })
  const client = configClient({ BOTTEGA_RECORD_API_URL: 'https://record.test' }, transport, 'token')
  const refusal = await setCredential(address, 'secret', client).catch((error) => String(error))
  expect(refusal).toContain('cannot access credentials for project alpha in space studio')
  expect(refusal).toContain('record space studio has no data key yet')
  expect(refusal).toContain('machine config machine register --space studio')
  expect(refusal).not.toContain('machine config machine trust')
  expect(refusal).not.toContain('lacks config access')
  expect(transport).toHaveBeenCalledTimes(1)
})

test('set credential without a project name names its space when it has no data key', async () => {
  const client = configClient(
    { BOTTEGA_RECORD_API_URL: 'https://record.test' },
    async () => Response.json({ error: 'missing' }, { status: 404 }),
    'token',
  )
  const refusal = await setCredential(
    { ...address, projectName: undefined },
    'secret',
    client,
  ).catch((error) => String(error))
  expect(refusal).toContain('cannot access credentials for space studio:')
  expect(refusal).not.toContain('undefined')
})

test('set credential gives the machine trust remedy when the data key has no wrap', async () => {
  const keyId = await machineKeyId(pair.publicKey)
  const createDataKey = mock(async () => ({ id: '', version: 1 }))
  const client = {
    currentDataKey: async () => ({
      id: '01990000-0000-7000-8000-000000000003',
      version: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      retiredAt: null,
      wraps: [],
    }),
    createDataKey,
    listMachineKeys: async () => [{ keyId, userId: 'signed-in-user', revokedAt: null }],
    readTrustLog: async () => [],
    whoami: async () => ({
      user: { id: 'signed-in-user' },
      memberships: [],
    }),
  } as unknown as ConfigClient
  const refusal = await setCredential(address, 'secret', client).catch((error) => String(error))
  expect(refusal).toContain('this machine is not trusted in record space studio')
  expect(refusal).toContain('machine config machine trust')
  expect(refusal).not.toContain('lacks config access')
  expect(createDataKey).not.toHaveBeenCalled()
})

test('set credential account-switch refusal does not claim config access is missing', async () => {
  const keyId = await machineKeyId(pair.publicKey)
  const client = {
    currentDataKey: async () => ({
      id: '01990000-0000-7000-8000-000000000003',
      version: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      retiredAt: null,
      wraps: [],
    }),
    listMachineKeys: async () => [{ keyId, userId: 'other-user', revokedAt: null }],
    readTrustLog: async () => [],
    whoami: async () => ({
      user: { id: 'signed-in-user' },
      memberships: [],
    }),
  } as unknown as ConfigClient
  const refusal = await setCredential(address, 'secret', client).catch((error) => String(error))
  expect(refusal).toContain('belongs to another account; sign back in as that account')
  expect(refusal).not.toContain('lacks config access')
})

test('set account credential gives the personal-space registration remedy', async () => {
  const client = configClient(
    { BOTTEGA_RECORD_API_URL: 'https://record.test' },
    async () => Response.json({ error: 'missing' }, { status: 404 }),
    'token',
  )
  await expect(
    setCredential(
      { ...address, account: true, projectId: null, projectName: undefined },
      'secret',
      client,
    ),
  ).rejects.toThrow('record space studio has no data key yet')
})

test('set credential propagates a non-data-key 404 unchanged', async () => {
  const userId = '01990000-0000-7000-8000-000000000003'
  const keyId = await machineKeyId(pair.publicKey)
  await pinTrustedMachine(keyId, pair.publicKey, 'current')
  writeHostedConfigIdentity({
    spaceId: address.destinationSpaceId,
    userId,
  })
  const dekId = '01990000-0000-7000-8000-000000000003'
  const dek = generateDataKey()
  const wrapped = await wrapDataKey({
    dek,
    wrapContext: { spaceId: address.destinationSpaceId, dekId, dekVersion: 1 },
    senderPrivateKey: pair.privateKey,
    senderPublicKey: pair.publicKey,
    recipientPublicKey: pair.publicKey,
  })
  const occupancy = new ConfigClientError('response', '/v1/config/secrets/OPENROUTER_API_KEY', 404)
  const client = {
    currentDataKey: async () => ({
      id: dekId,
      version: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      retiredAt: null,
      wraps: [
        {
          recipientKeyId: keyId,
          senderKeyId: keyId,
          enc: Buffer.from(wrapped.enc).toString('base64url'),
          ciphertext: Buffer.from(wrapped.ciphertext).toString('base64url'),
        },
      ],
    }),
    readTrustLog: async () => [],
    listMachineKeys: async () => [{ keyId, userId, revokedAt: null }],
    listSecrets: async () => [],
    listDataKeys: async () => [
      {
        id: dekId,
        version: 1,
        createdAt: '2026-01-01T00:00:00.000Z',
        retiredAt: null,
        wraps: [],
      },
    ],
    getSecret: async () => null,
    whoami: async () => ({ user: { id: userId }, activeSpaceId: address.destinationSpaceId }),
    putSecret: async () => {
      throw occupancy
    },
  } as unknown as ConfigClient
  await expect(setCredential(address, 'secret', client)).rejects.toBe(occupancy)
})

test('trusted machine without a wrap names the no-wrap condition', async () => {
  const keyId = await machineKeyId(pair.publicKey)
  await pinTrustedMachine(keyId, pair.publicKey, 'current')
  const client = {
    currentDataKey: async () => ({
      id: '01990000-0000-7000-8000-000000000003',
      version: 1,
      createdAt: '2026-01-01T00:00:00.000Z',
      retiredAt: null,
      wraps: [],
    }),
    listMachineKeys: async () => [{ keyId, userId: 'signed-in-user', revokedAt: null }],
    readTrustLog: async () => [],
    whoami: async () => ({
      user: { id: 'signed-in-user' },
      memberships: [],
    }),
  } as unknown as ConfigClient
  const refusal = await setCredential(address, 'secret', client).catch((error) => String(error))
  expect(refusal).toContain('this machine has no data-key wrap in record space studio')
  expect(refusal).not.toContain('null')
  expect(refusal).not.toContain('not trusted')
})

test('set credential refuses a blank value with the credential remedy before writing', async () => {
  const putSecret = mock(async () => ({}))
  const client = { putSecret } as unknown as ConfigClient

  await expect(setCredential(address, '', client)).rejects.toThrow(
    'credential set openrouter/api-key --project alpha',
  )
  expect(putSecret).not.toHaveBeenCalled()
})

test('set credential writes a project-bound row with its metadata and hint', async () => {
  const keyId = await machineKeyId(pair.publicKey)
  await pinTrustedMachine(keyId, pair.publicKey, 'current')
  writeHostedConfigIdentity({
    spaceId: address.destinationSpaceId,
    userId: '01990000-0000-7000-8000-000000000003',
  })
  const dekId = '01990000-0000-7000-8000-000000000004'
  const dek = generateDataKey()
  const wrapped = await wrapDataKey({
    dek,
    wrapContext: { spaceId: address.destinationSpaceId, dekId, dekVersion: 1 },
    senderPrivateKey: pair.privateKey,
    senderPublicKey: pair.publicKey,
    recipientPublicKey: pair.publicKey,
  })
  const encode = (value: Uint8Array) => Buffer.from(value).toString('base64url')
  const stored = new Map<string, Record<string, unknown>>()
  const putSecret = mock(
    async (key: string, input: Record<string, unknown>, destination: ConfigWriteDestination) => {
      const row = {
        ...input,
        key,
        rowVersion: 1,
        updatedAt: '2026-11-18T00:00:00.000Z',
      }
      stored.set(String(destination.projectId ?? ''), row)
      return row
    },
  )
  const dataKey = {
    id: dekId,
    version: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    retiredAt: null,
    wraps: [
      {
        recipientKeyId: keyId,
        senderKeyId: keyId,
        enc: encode(wrapped.enc),
        ciphertext: encode(wrapped.ciphertext),
      },
    ],
  }
  const client = {
    readTrustLog: async () => [],
    currentDataKey: async () => dataKey,
    listDataKeys: async () => [dataKey],
    listMachineKeys: async () => [],
    listSecrets: async () => [],
    getSecret: async (
      _key: string,
      _scope: string,
      _environment: string,
      destination: { projectId?: string | null } = {},
    ) => {
      const row = stored.get(String(destination.projectId ?? ''))
      if (row) return row
      throw new ConfigClientError('response', '/v1/config/secrets/OPENROUTER_API_KEY', 404)
    },
    whoami: async () => ({
      user: { id: '01990000-0000-7000-8000-000000000003' },
      activeSpaceId: address.destinationSpaceId,
    }),
    putSecret,
  } as unknown as ConfigClient

  await setCredential(address, 'abcd-credential-value-wxyz', client)
  await setCredential(
    {
      ...address,
      account: true,
      projectId: null,
      projectName: undefined,
      reachSpaceIds: ['01990000-0000-7000-8000-000000000005'],
    },
    'abcd-account-value-wxyz',
    client,
  )

  expect(putSecret).toHaveBeenCalledTimes(2)
  expect(putSecret.mock.calls[0]?.[0]).toBe('openrouter/api-key#default@local')
  expect(putSecret.mock.calls[0]?.[1]).toMatchObject({
    projectId: address.projectId,
    provider: address.provider,
    name: address.name,
    type: address.type,
    mode: address.mode,
    environment: address.environment,
    hint: 'abcd…wxyz',
  })
  expect(putSecret.mock.calls[0]?.[2]).toEqual({
    destinationSpaceId: address.destinationSpaceId,
    projectId: address.projectId,
  })
  expect(putSecret.mock.calls[1]?.[1]).toMatchObject({
    projectId: null,
    reachSpaceIds: ['01990000-0000-7000-8000-000000000005'],
    hint: 'abcd…wxyz',
  })
  expect(putSecret.mock.calls[1]?.[2]).toEqual({
    destinationSpaceId: address.destinationSpaceId,
    projectId: null,
  })
})

test('delete credential explains how to recreate an absent project credential', async () => {
  const client = {
    getSecret: async () => {
      throw new ConfigClientError('response', '/v1/config/secrets/OPENROUTER_API_KEY', 404)
    },
  } as unknown as ConfigClient
  await expect(deleteCredential(address, client)).rejects.toThrow(
    'credential set openrouter/api-key --project alpha',
  )
})

test('service and operator resolution return the selected payer row value', async () => {
  const userId = '01990000-0000-7000-8000-000000000003'
  const dekId = '01990000-0000-7000-8000-000000000004'
  const keyId = await machineKeyId(pair.publicKey)
  await pinTrustedMachine(keyId, pair.publicKey, 'current')
  writeHostedConfigIdentity({ spaceId: address.destinationSpaceId, userId })
  const dek = generateDataKey()
  const wrapped = await wrapDataKey({
    dek,
    wrapContext: { spaceId: address.destinationSpaceId, dekId, dekVersion: 1 },
    senderPrivateKey: pair.privateKey,
    senderPublicKey: pair.publicKey,
    recipientPublicKey: pair.publicKey,
  })
  const encode = (value: Uint8Array) => Buffer.from(value).toString('base64url')
  const row = (key: string, scope: 'user' | 'space', projectId: string | null, value: string) => ({
    key,
    scope,
    projectId,
    environment: address.environment,
    provider: address.provider,
    name: address.name,
    type: address.type,
    hint: '4 characters',
    mode: address.mode,
    dekId,
    rowVersion: 1,
    updatedAt: '2026-11-08T00:00:00.000Z',
    envelope: encode(
      sealValue({
        dek,
        plaintext: new TextEncoder().encode(value),
        valueContext: {
          spaceId: address.destinationSpaceId,
          userId: scope === 'user' ? userId : null,
          keyName: key,
          environment: address.environment,
          dekId,
          rowVersion: 1,
        },
      }),
    ),
  })
  const personal = row('personal-row', 'user', address.projectId, 'personal-value')
  const shared = row('shared-row', 'space', null, 'shared-value')
  let preferences: object[] = []
  const getSecret = mock(async (key: string) => {
    const selected = [personal, shared].find((candidate) => candidate.key === key)
    if (!selected) throw new Error(`unexpected secret ${key}`)
    return selected
  })
  const client = {
    readTrustLog: async () => [],
    listSecrets: async () => [personal, shared],
    readCredentialPreferences: async () => preferences,
    getSecret,
    getDataKey: async () => ({
      id: dekId,
      version: 1,
      createdAt: '2026-11-08T00:00:00.000Z',
      retiredAt: null,
      wraps: [
        {
          recipientKeyId: keyId,
          senderKeyId: keyId,
          enc: encode(wrapped.enc),
          ciphertext: encode(wrapped.ciphertext),
        },
      ],
    }),
    whoami: async () => ({
      user: { id: userId },
      activeSpaceId: address.destinationSpaceId,
      memberships: [
        { space_id: address.destinationSpaceId, slug: address.spaceName, permission: 'write' },
      ],
    }),
    listMachineKeys: async () => [
      {
        keyId,
        publicKey: encode(pair.publicKey),
        label: 'current',
        createdAt: '2026-11-08T00:00:00.000Z',
        revokedAt: null,
        userId,
      },
    ],
  } as unknown as ConfigClient

  expect((await resolveCredentialValue(address, client)).value).toBe('personal-value')
  expect(await resolveProjectOperatorCredential(project, identity, client)).toBe('personal-value')

  preferences = [
    {
      projectId: address.projectId,
      provider: address.provider,
      name: address.name,
      type: address.type,
      mode: address.mode,
      environment: address.environment,
      payer: 'shared',
      binding: 'space',
    },
  ]
  expect((await resolveCredentialValue(address, client)).value).toBe('shared-value')
})

test('operator resolution returns undefined when no credential matches', async () => {
  expect(
    await resolveProjectOperatorCredential(project, identity, metadataClient([])),
  ).toBeUndefined()
})

test('operator resolution propagates a client failure', async () => {
  const client = metadataClient([])
  client.listSecrets = async () => {
    throw new Error('host unavailable')
  }
  await expect(resolveProjectOperatorCredential(project, identity, client)).rejects.toThrow(
    'host unavailable',
  )
})

test('credential presence resolves a project-bound row from metadata only', async () => {
  expect(
    await projectHasCredential(project, identity, metadataClient([metadataRow(address.projectId)])),
  ).toBe(true)
})

test('credential presence resolves a space-bound row from metadata only', async () => {
  expect(await projectHasCredential(project, identity, metadataClient([metadataRow(null)]))).toBe(
    true,
  )
})

test('credential presence rejects a row with a different name', async () => {
  expect(
    await projectHasCredential(project, identity, metadataClient([metadataRow(null, 'other')])),
  ).toBe(false)
})

test('operator presence matches the named identity rather than the project default', async () => {
  const named = { provider: address.provider, name: 'metrics', type: 'token' }
  const defaultRow = metadataRow(address.projectId)
  expect(await projectHasCredential(project, named, metadataClient([defaultRow]))).toBe(false)
  expect(
    await projectHasCredential(
      project,
      named,
      metadataClient([defaultRow, metadataRow(address.projectId, 'metrics', 'token')]),
    ),
  ).toBe(true)
  expect(
    await resolveProjectOperatorCredential(project, named, metadataClient([defaultRow])),
  ).toBeUndefined()
})
