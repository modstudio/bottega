import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BoundExceededError } from './call-budgets.ts'
import {
  type ConfigCallObservation,
  type ConfigClient,
  ConfigClientError,
  configClient,
  machineConfigClient,
} from './config-client.ts'
import { CONFIG_HOME_ENV } from './config-directory.ts'
import { CALLER_HEADER_NAME, withRecordCaller } from './record-caller.ts'
import { clearRecordMachineKey, writeRecordMachineKey } from './record-machine-key.ts'
import { forgetRecordSessionToken, writeRecordSessionToken } from './record-session.ts'
import { recordSessionPath, recordSessionStampPath, STATE_HOME_ENV } from './state-directory.ts'

test('missing URL or session is a typed not-configured error', () => {
  expect(() =>
    configClient(
      {
        [CONFIG_HOME_ENV]: '/definitely-missing-config',
      },
      fetch,
      null,
    ),
  ).toThrow(ConfigClientError)
  expect(() =>
    configClient({ BOTTEGA_RECORD_API_URL: 'https://record.test' }, fetch, null),
  ).toThrow('hosted config is not configured')
})

test('config client names an unreachable route and response status without exposing bodies', async () => {
  const unreachable = configClient(
    { BOTTEGA_RECORD_API_URL: 'https://record.test' },
    async () => {
      throw new Error('secret body')
    },
    'test',
  )
  let unreachableError: unknown
  try {
    await unreachable.listSecrets()
  } catch (caught) {
    unreachableError = caught
  }
  expect(unreachableError).toMatchObject({ reason: 'unreachable' })
  const unreachableRoute = new URL(
    (unreachableError as ConfigClientError).route,
    'https://record.test',
  )
  expect(unreachableRoute.pathname).toBe('/v1/config/secrets')
  expect(unreachableRoute.searchParams.get('environment')).toBe('default')
  const refused = configClient(
    { BOTTEGA_RECORD_API_URL: 'https://record.test' },
    async () => new Response('secret body', { status: 403 }),
    'test',
  )
  let error: unknown
  try {
    await refused.listSecrets()
  } catch (caught) {
    error = caught
  }
  expect(error).toBeInstanceOf(ConfigClientError)
  expect(error).toMatchObject({ reason: 'response', status: 403 })
  expect((error as Error).message).not.toContain('secret body')
})

test('config client preserves a JSON refusal error and remedy', async () => {
  const client = configClient(
    { BOTTEGA_RECORD_API_URL: 'https://record.test' },
    async () =>
      Response.json(
        { error: 'signed-in user lacks config access', remedy: 'ask a space owner to grant it' },
        { status: 422 },
      ),
    'test',
  )
  const refusal = client.listSecrets()
  await expect(refusal).rejects.toThrow(
    'signed-in user lacks config access; ask a space owner to grant it',
  )
  await expect(refusal).rejects.toMatchObject({
    error: 'signed-in user lacks config access',
    remedy: 'ask a space owner to grant it',
  })
})

test('config client preserves a hosted transport bound and its remedy', async () => {
  const bound = new BoundExceededError(
    'https://record.test/v1/whoami',
    'hosted-api',
    'deadline',
    30_000,
  )
  const client = configClient(
    { BOTTEGA_RECORD_API_URL: 'https://record.test' },
    async () => {
      throw bound
    },
    'test',
  )

  await expect(client.whoami()).rejects.toMatchObject({
    reason: 'unreachable',
    error: bound.message,
  })
  await expect(client.whoami()).rejects.toThrow(bound.message)
})

test('config client sends the active caller header', async () => {
  let caller: string | null = null
  const client = configClient(
    { BOTTEGA_RECORD_API_URL: 'https://record.test' },
    async (_input, init) => {
      caller = new Headers(init?.headers).get(CALLER_HEADER_NAME)
      return Response.json({
        user: { id: 'user' },
        activeSpaceId: null,
        personalSpaceId: null,
        memberships: [],
      })
    },
    'test',
  )

  await withRecordCaller('cli:machine/config/secret/list', () => client.whoami())
  expect(caller as string | null).toBe('cli:machine/config/secret/list')
})

test('machine config client sends only its stored machine credential', async () => {
  const configHome = mkdtempSync(join(tmpdir(), 'machine-config-client-'))
  const environment = {
    BOTTEGA_KEYSTORE: 'file',
    BOTTEGA_RECORD_API_URL: 'https://record.test',
    [CONFIG_HOME_ENV]: configHome,
  }
  let headers = new Headers()
  try {
    writeRecordMachineKey('fixture-machine-key', environment)
    const client = machineConfigClient(environment, async (_input, init) => {
      headers = new Headers(init?.headers)
      return Response.json({
        user: { id: 'machine-user' },
        activeSpaceId: 'space-a',
        personalSpaceId: 'space-a',
        memberships: [],
      })
    })

    await client.whoami()

    expect(headers.get('x-api-key')).toBe('fixture-machine-key')
    expect(headers.has('authorization')).toBe(false)
  } finally {
    clearRecordMachineKey(environment)
    rmSync(configHome, { recursive: true, force: true })
  }
})

test('stored-token config client falls back to only its stored machine credential', async () => {
  const configHome = mkdtempSync(join(tmpdir(), 'stored-machine-config-client-'))
  const stateHome = mkdtempSync(join(tmpdir(), 'stored-machine-config-state-'))
  const originalConfigHome = process.env[CONFIG_HOME_ENV]
  const originalStateHome = process.env[STATE_HOME_ENV]
  const originalKeyStore = process.env.BOTTEGA_KEYSTORE
  let headers = new Headers()
  try {
    process.env[CONFIG_HOME_ENV] = configHome
    process.env[STATE_HOME_ENV] = stateHome
    process.env.BOTTEGA_KEYSTORE = 'file'
    forgetRecordSessionToken()
    writeRecordMachineKey('stored-machine-key')
    const client = configClient(
      { BOTTEGA_RECORD_API_URL: 'https://record.test' },
      async (_input, init) => {
        headers = new Headers(init?.headers)
        return Response.json({
          user: { id: 'machine-user' },
          activeSpaceId: 'space-a',
          personalSpaceId: 'space-a',
          memberships: [],
        })
      },
    )

    await client.whoami()

    expect(headers.get('x-api-key')).toBe('stored-machine-key')
    expect(headers.has('authorization')).toBe(false)
  } finally {
    clearRecordMachineKey()
    forgetRecordSessionToken()
    rmSync(configHome, { recursive: true, force: true })
    rmSync(stateHome, { recursive: true, force: true })
    if (originalConfigHome === undefined) delete process.env[CONFIG_HOME_ENV]
    else process.env[CONFIG_HOME_ENV] = originalConfigHome
    if (originalStateHome === undefined) delete process.env[STATE_HOME_ENV]
    else process.env[STATE_HOME_ENV] = originalStateHome
    if (originalKeyStore === undefined) delete process.env.BOTTEGA_KEYSTORE
    else process.env.BOTTEGA_KEYSTORE = originalKeyStore
  }
})

test('stored-token config client keys memoized reads on the current session', async () => {
  const stateHome = mkdtempSync(join(tmpdir(), 'config-client-session-'))
  const originalStateHome = process.env[STATE_HOME_ENV]
  const originalKeyStore = process.env.BOTTEGA_KEYSTORE
  const authorizations: string[] = []
  try {
    process.env[STATE_HOME_ENV] = stateHome
    process.env.BOTTEGA_KEYSTORE = 'file'
    writeRecordSessionToken('first-token')
    const client = configClient(
      { BOTTEGA_RECORD_API_URL: 'https://record.test' },
      async (_input, init) => {
        authorizations.push(new Headers(init?.headers).get('authorization') ?? '')
        return Response.json({
          user: { id: authorizations.length === 1 ? 'first-user' : 'second-user' },
          activeSpaceId: null,
          personalSpaceId: null,
          memberships: [],
        })
      },
    )

    await expect(client.whoami()).resolves.toMatchObject({ user: { id: 'first-user' } })
    writeFileSync(recordSessionPath(process.env), 'second-token', { mode: 0o600 })
    writeFileSync(recordSessionStampPath(process.env), 'externally-changed', { mode: 0o600 })
    await expect(client.whoami()).resolves.toMatchObject({ user: { id: 'second-user' } })

    expect(authorizations).toEqual(['Bearer first-token', 'Bearer second-token'])
  } finally {
    forgetRecordSessionToken()
    rmSync(stateHome, { recursive: true, force: true })
    if (originalStateHome === undefined) delete process.env[STATE_HOME_ENV]
    else process.env[STATE_HOME_ENV] = originalStateHome
    if (originalKeyStore === undefined) delete process.env.BOTTEGA_KEYSTORE
    else process.env.BOTTEGA_KEYSTORE = originalKeyStore
  }
})

test('stored-token config client prefers its stored session over its stored machine credential', async () => {
  const configHome = mkdtempSync(join(tmpdir(), 'session-machine-config-client-'))
  const stateHome = mkdtempSync(join(tmpdir(), 'session-machine-config-state-'))
  const originalConfigHome = process.env[CONFIG_HOME_ENV]
  const originalStateHome = process.env[STATE_HOME_ENV]
  const originalKeyStore = process.env.BOTTEGA_KEYSTORE
  let headers = new Headers()
  try {
    process.env[CONFIG_HOME_ENV] = configHome
    process.env[STATE_HOME_ENV] = stateHome
    process.env.BOTTEGA_KEYSTORE = 'file'
    writeRecordSessionToken('stored-session-token')
    writeRecordMachineKey('stored-machine-key')
    const client = configClient(
      { BOTTEGA_RECORD_API_URL: 'https://record.test' },
      async (_input, init) => {
        headers = new Headers(init?.headers)
        return Response.json({
          user: { id: 'session-user' },
          activeSpaceId: 'space-a',
          personalSpaceId: 'space-a',
          memberships: [],
        })
      },
    )

    await client.whoami()

    expect(headers.get('authorization')).toBe('Bearer stored-session-token')
    expect(headers.has('x-api-key')).toBe(false)
  } finally {
    clearRecordMachineKey()
    forgetRecordSessionToken()
    rmSync(configHome, { recursive: true, force: true })
    rmSync(stateHome, { recursive: true, force: true })
    if (originalConfigHome === undefined) delete process.env[CONFIG_HOME_ENV]
    else process.env[CONFIG_HOME_ENV] = originalConfigHome
    if (originalStateHome === undefined) delete process.env[STATE_HOME_ENV]
    else process.env[STATE_HOME_ENV] = originalStateHome
    if (originalKeyStore === undefined) delete process.env.BOTTEGA_KEYSTORE
    else process.env.BOTTEGA_KEYSTORE = originalKeyStore
  }
})

test('config client decodes a machine signing public key', async () => {
  const signingPublicKey = Uint8Array.from({ length: 32 }, (_, index) => index)
  const client = configClient(
    { BOTTEGA_RECORD_API_URL: 'https://record.test' },
    async () =>
      Response.json({
        items: [
          {
            keyId: 'machine-key',
            publicKey: 'public-key',
            signingPublicKey: Buffer.from(signingPublicKey).toString('base64url'),
            label: 'fixture',
            createdAt: '2026-11-13T00:00:00.000Z',
            revokedAt: null,
            userId: 'user',
          },
        ],
      }),
    'test',
  )

  await expect(client.listMachineKeys()).resolves.toMatchObject([{ signingPublicKey }])
})

test('config client refuses a non-JSON response with its source and response facts', async () => {
  const client = configClient(
    { BOTTEGA_RECORD_API_URL: 'https://record.test' },
    async () =>
      new Response('<html>app</html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      }),
    'test',
  )
  await expect(client.whoami()).rejects.toThrow(
    'hosted config refused the response from https://record.test/v1/whoami (status 200, content type text/html)',
  )
})

test('config client reserves the sign-in remedy for 401 responses', async () => {
  const serverError = configClient(
    { BOTTEGA_RECORD_API_URL: 'https://record.test' },
    async () =>
      new Response('internal error', {
        status: 500,
        headers: { 'content-type': 'text/plain' },
      }),
    'test',
  )
  const unauthorized = configClient(
    { BOTTEGA_RECORD_API_URL: 'https://record.test' },
    async () => new Response('not JSON', { status: 401 }),
    'test',
  )

  await expect(serverError.whoami()).rejects.toThrow(
    'hosted config route /v1/whoami returned HTTP 500 (content type text/plain)',
  )
  await expect(serverError.whoami()).rejects.not.toThrow('missing or expired')
  await expect(unauthorized.whoami()).rejects.toThrow('record session is missing or expired')
})

test('response diagnostics remove URL credentials, queries, and fragments', async () => {
  const errors: string[] = []
  for (const url of [
    'https://username:password@record.test',
    'https://record.test?token=query-secret#fragment-secret',
  ]) {
    const client = configClient(
      { BOTTEGA_RECORD_API_URL: url },
      async () => new Response('html', { headers: { 'content-type': 'text/html' } }),
      'test',
    )
    try {
      await client.whoami()
    } catch (error) {
      errors.push((error as Error).message)
    }
  }
  expect(errors).toHaveLength(2)
  expect(errors.every((message) => message.includes('https://record.test/'))).toBe(true)
  for (const secret of ['username', 'password', 'query-secret', 'fragment-secret'])
    expect(errors.join('\n')).not.toContain(secret)
})

test('every space-scoped config client call sends its destination header', async () => {
  const authorization = [
    'createMachineKeyClaimChallenge',
    'claimMachineKey',
    'revokeMachineKey',
    'readTrustLog',
    'appendTrustLogEntry',
    'allocateMachineJoinNameplate',
    'postMachineJoinMessage',
    'readMachineJoinMessages',
    'failMachineJoinNameplate',
  ] as const satisfies readonly (keyof ConfigClient)[]
  const values = [
    'listEntries',
    'getEntry',
    'putEntry',
    'deleteEntry',
    'listSecrets',
    'getSecret',
    'putSecret',
    'deleteSecret',
  ] as const satisfies readonly (keyof ConfigClient)[]
  const preferences = [
    'listCredentialPreferences',
    'readCredentialPreferences',
    'putCredentialPreference',
    'deleteCredentialPreference',
  ] as const satisfies readonly (keyof ConfigClient)[]
  const keys = [
    'currentDataKey',
    'listDataKeys',
    'getDataKey',
    'createDataKey',
    'addWraps',
    'retireDataKey',
    'listMachineKeys',
    'registerMachineKey',
    'listMachineCredentials',
    'deleteMachineCredential',
  ] as const satisfies readonly (keyof ConfigClient)[]
  // whoami is the only exemption because identity is not scoped to one space.
  const exempt = [
    'whoami',
    'mintMachineCredential',
  ] as const satisfies readonly (keyof ConfigClient)[]
  const headers: string[] = []
  const client = configClient(
    { BOTTEGA_RECORD_API_URL: 'https://record.test' },
    async (_input, init) => {
      headers.push(new Headers(init?.headers).get('x-record-space') ?? '')
      return Response.json({
        items: [],
        wraps: [],
        entries: [],
        hash: '',
        nameplate: '1',
        expiresAt: '2030-01-01T00:00:00.000Z',
        messages: [],
      })
    },
    'test',
  )
  const destination = { destinationSpaceId: 'space-destination' }
  const entry = {
    scope: 'user' as const,
    environment: 'default',
    value: 'value',
    expectedRowVersion: null,
  }
  const deleteInput = { scope: 'user' as const, environment: 'default', expectedRowVersion: 1 }
  const preference = {
    projectId: null,
    provider: 'provider',
    name: null,
    type: 'api-key',
    mode: 'default' as const,
    environment: 'local' as const,
    payer: 'personal' as const,
    binding: 'space' as const,
  }
  await Promise.all([
    client.createMachineKeyClaimChallenge('key', destination),
    client.claimMachineKey('key', 'challenge', 'nonce', destination),
    client.revokeMachineKey('key', destination),
    client.readTrustLog(destination),
    client.appendTrustLogEntry(null, new Uint8Array(), destination),
    client.allocateMachineJoinNameplate(destination),
    client.postMachineJoinMessage(
      '1',
      '00000000000000000000000000000000',
      'phase',
      new Uint8Array(),
      destination,
    ),
    client.readMachineJoinMessages('1', '00000000000000000000000000000000', destination),
    client.failMachineJoinNameplate('1', '00000000000000000000000000000000', destination),
    client.listEntries('default', destination),
    client.getEntry('key', 'user', 'default', destination),
    client.putEntry('key', entry, destination),
    client.deleteEntry('key', deleteInput, destination),
    client.listSecrets('default', destination),
    client.getSecret('key', 'user', 'default', destination),
    client.putSecret('key', { ...entry, dekId: 'dek', envelope: 'envelope' }, destination),
    client.deleteSecret('key', deleteInput, destination),
    client.listCredentialPreferences(destination),
    client.readCredentialPreferences(preference, destination),
    client.putCredentialPreference(preference, destination),
    client.deleteCredentialPreference(preference, destination),
    client.currentDataKey('key', destination),
    client.listDataKeys(destination),
    client.getDataKey('dek', 'key', destination),
    client.createDataKey({ dekId: 'dek', version: 1, wraps: [] }, destination),
    client.addWraps('dek', [], destination),
    client.retireDataKey('dek', destination),
    client.listMachineKeys(destination),
    client.registerMachineKey('key', 'public', 'label', destination),
    client.listMachineCredentials(destination),
    client.deleteMachineCredential('key', destination),
  ])
  expect(Object.keys(client).sort()).toEqual(
    [...authorization, ...values, ...preferences, ...keys, ...exempt].sort(),
  )
  expect(headers).toHaveLength(
    authorization.length + values.length + preferences.length + keys.length,
  )
  expect(headers.every((header) => header === destination.destinationSpaceId)).toBe(true)
})

test('machine credential client calls omit the destination header when none is given', async () => {
  const headers: Headers[] = []
  const client = configClient(
    { BOTTEGA_RECORD_API_URL: 'https://record.test' },
    async (_input, init) => {
      headers.push(new Headers(init?.headers))
      return Response.json({ credentials: [], deleted: false })
    },
    'test',
  )

  await client.listMachineCredentials()
  await client.deleteMachineCredential('key')

  expect(headers).toHaveLength(2)
  expect(headers.every((value) => !value.has('x-record-space'))).toBe(true)
})

test('a throwing outcome recorder does not fail the hosted config call', async () => {
  let observation: ConfigCallObservation | undefined
  let recorderInvoked!: () => void
  const invoked = new Promise<void>((resolve) => {
    recorderInvoked = resolve
  })
  const client = configClient(
    { BOTTEGA_RECORD_API_URL: 'https://record.test' },
    async () =>
      Response.json({
        user: { id: 'user' },
        activeSpaceId: null,
        personalSpaceId: null,
        memberships: [],
      }),
    'test',
    undefined,
    (received) => {
      observation = received
      recorderInvoked()
      throw new Error('fixture recording failure')
    },
  )
  await expect(client.whoami()).resolves.toEqual({
    user: { id: 'user' },
    activeSpaceId: null,
    personalSpaceId: null,
    memberships: [],
  })
  await invoked
  expect(observation).toMatchObject({ route: '/v1/whoami', status: 200, error: null })
})

test('config client records a failed transport observation', async () => {
  let observationRecorded!: (observation: ConfigCallObservation) => void
  const observation = new Promise<ConfigCallObservation>((resolve) => {
    observationRecorded = resolve
  })
  const client = configClient(
    { BOTTEGA_RECORD_API_URL: 'https://record.test' },
    async () => {
      throw new Error('fixture transport failure')
    },
    'test',
    undefined,
    observationRecorded,
  )

  await expect(client.whoami()).rejects.toMatchObject({ reason: 'unreachable' })
  expect(await observation).toMatchObject({
    route: '/v1/whoami',
    status: null,
    error: expect.any(Error),
  })
})
