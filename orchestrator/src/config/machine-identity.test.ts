import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { type ConfigClient, ConfigClientError } from '../../../shared/config-client.ts'
import { CONFIG_HOME_ENV } from '../../../shared/config-directory.ts'
import {
  hostedConfigSpacePath,
  writeHostedConfigIdentity,
} from '../../../shared/hosted-config-space.ts'
import { HostedOpenError } from '../../../shared/hosted-secret-opening.ts'
import { machineKeyId } from '../../../shared/machine-key-id.ts'
import { readMachineKey, writeMachineKey } from '../../../shared/machine-key-store.ts'
import * as machineSigningKey from '../../../shared/machine-signing-key.ts'
import { pinnedUserMismatchRemedy } from '../../../shared/record-remedies.ts'
import {
  generateMachineKeyPair,
  KEY_SIZE,
  openValue,
  sealClaimChallenge,
  unwrapDataKey,
} from '../../../shared/secret-envelope.ts'
import { readTrustList } from '../../../shared/trust-list.ts'
import {
  decodeTrustLogEntry,
  trustLogEntryHash,
  verifyTrustLog,
} from '../../../shared/trust-log.ts'
import { readRememberedTrustLogHead } from '../../../shared/trust-log-head.ts'
import type { TypedRotation } from '../config-store/typed-rotation.ts'
import { configHome } from './config-entry-policy.ts'
import { readCachedDisplayTimezone, writeCachedDisplayTimezone } from './display-timezone-cache.ts'
import {
  claimCurrentMachineKey,
  homeSpaceConfirmation,
  machineInit,
  machineRevoke,
  machineTrust,
} from './machine-identity.ts'
import { rotationFixture } from './machine-identity-rotation.fixture.ts'
import {
  deleteEntry,
  deleteMachineEntry,
  getConfigEntry,
  setConfigEntry,
} from './machine-settings.ts'

const roots: string[] = []
let previousConfigHome: string | undefined, previousKeystore: string | undefined
beforeEach(() => {
  previousConfigHome = process.env.BOTTEGA_CONFIG_HOME
  previousKeystore = process.env.BOTTEGA_KEYSTORE
})
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  if (previousConfigHome === undefined) delete process.env.BOTTEGA_CONFIG_HOME
  else process.env.BOTTEGA_CONFIG_HOME = previousConfigHome
  if (previousKeystore === undefined) delete process.env.BOTTEGA_KEYSTORE
  else process.env.BOTTEGA_KEYSTORE = previousKeystore
})

test('the declared home chooses machine and hosted keys and refuses an unsupported scope with its remedy', () => {
  expect(configHome('routing.cost_policy')).toBe('machine')
  expect(configHome('autonomy.preset')).toBe('user')
  expect(configHome('display.timezone')).toBe('user')
  expect(() => configHome('display.timezone', 'machine')).toThrow('its home is hosted user scope')
  expect(() => configHome('subscription.codex.monthly_usd', 'space')).toThrow(
    `refusing config key subscription.codex.monthly_usd in hosted space scope: its home is hosted user scope\nrefusal: config.key-wrong-home\ncleared by: write it with \`${PLATFORM_SLUG} config set subscription.codex.monthly_usd <value>\``,
  )
  expect(() => configHome('subscription.codex.monthly_usd', 'machine', 'get')).toThrow(
    `${PLATFORM_SLUG} config get subscription.codex.monthly_usd`,
  )
  expect(() => configHome('routing.cost_policy', 'space', 'get')).toThrow(
    `${PLATFORM_SLUG} config get routing.cost_policy --machine`,
  )
  expect(() => configHome('unknown.key')).toThrow(
    `accepted registered setting key families are machine catalogue keys, display.timezone, autonomy.*, and subscription.<harness>.monthly_usd; configuration value paths have two or three lower-case slug segments separated by /\nrefusal: config.key-family-unknown\ncleared by: use a key from an accepted family; ${PLATFORM_SLUG} config list --machine names the machine keys`,
  )
})

test('machine delete refuses an unknown key with every accepted family and the list remedy', () => {
  expect(() => deleteMachineEntry('unknown.key')).toThrow(
    'accepted families are machine catalogue keys and autonomy.*',
  )
  expect(() => deleteMachineEntry('unknown.key')).toThrow(
    `inspect machine keys with \`${PLATFORM_SLUG} config list --machine\``,
  )
})

test('routing cost policy defaults to machine.toml without reading hosted scopes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'config-home-'))
  roots.push(root)
  const env = { HOME: root, [CONFIG_HOME_ENV]: join(root, 'config') }
  const client = {
    listEntries: async () => {
      throw new Error('unexpected hosted list')
    },
    getEntry: async () => {
      throw new Error('unexpected hosted read')
    },
    putEntry: async () => {
      throw new Error('unexpected hosted write')
    },
  } as unknown as ConfigClient

  await setConfigEntry(
    'routing.cost_policy',
    '{"enabled":false}',
    undefined,
    undefined,
    client,
    env,
  )
  await expect(
    getConfigEntry('routing.cost_policy', undefined, client, env),
  ).resolves.toMatchObject({
    key: 'routing.cost_policy',
    value: '{"enabled":false}',
    home: 'machine',
    source: 'machine.toml',
  })
})

test('machine-home set and get do not construct an unconfigured hosted client', async () => {
  const root = mkdtempSync(join(tmpdir(), 'config-recordless-'))
  roots.push(root)
  const env = { HOME: root, [CONFIG_HOME_ENV]: join(root, 'config') }
  const notConfigured = () => {
    throw new ConfigClientError('not-configured', '/v1/config')
  }

  await expect(
    setConfigEntry(
      'routing.cost_policy',
      '{"enabled":false}',
      undefined,
      undefined,
      undefined,
      env,
      notConfigured,
    ),
  ).resolves.toMatchObject({ home: 'machine' })
  await expect(
    getConfigEntry('routing.cost_policy', undefined, undefined, env, notConfigured),
  ).resolves.toMatchObject({
    value: '{"enabled":false}',
    source: 'machine.toml',
  })
})

test('effective machine get prefers the declared environment over machine.toml', async () => {
  const root = mkdtempSync(join(tmpdir(), 'config-env-'))
  roots.push(root)
  const config = join(root, 'config')
  const env = { HOME: root, [CONFIG_HOME_ENV]: config, BOTTEGA_HUB_PORT: '9100' }
  mkdirSync(config)
  writeFileSync(join(config, 'machine.toml'), '[hub]\nport = 9000\n')
  const client = { listEntries: async () => [] } as unknown as ConfigClient

  await expect(getConfigEntry('hub.port', undefined, client, env)).resolves.toMatchObject({
    value: '9100',
    source: 'env:BOTTEGA_HUB_PORT',
    shadowed: { source: 'machine.toml', value: '9000' },
  })
})

test('explicit machine get still reports the effective environment value', async () => {
  const root = mkdtempSync(join(tmpdir(), 'config-file-only-'))
  roots.push(root)
  const config = join(root, 'config')
  const env = { HOME: root, [CONFIG_HOME_ENV]: config, BOTTEGA_HUB_PORT: '9100' }
  mkdirSync(config)
  writeFileSync(join(config, 'machine.toml'), '[hub]\nport = 9000\n')

  await expect(getConfigEntry('hub.port', 'machine', undefined, env)).resolves.toMatchObject({
    value: '9100',
    source: 'env:BOTTEGA_HUB_PORT',
    shadowed: { source: 'machine.toml', value: '9000' },
  })
})

test('subscription space refusal happens before any hosted write', async () => {
  const calls: string[] = []
  const client = {
    getEntry: async () => {
      calls.push('get')
      return {}
    },
    putEntry: async () => {
      calls.push('put')
      return {}
    },
  } as unknown as ConfigClient

  await expect(
    setConfigEntry('subscription.codex.monthly_usd', '200', 'space', undefined, client),
  ).rejects.toThrow('its home is hosted user scope')
  expect(calls).toEqual([])
})

test('invalid hosted subscription and autonomy values are refused before any write', async () => {
  const calls: string[] = []
  const client = {
    getEntry: async () => {
      calls.push('get')
      return {}
    },
    putEntry: async () => {
      calls.push('put')
      return {}
    },
  } as unknown as ConfigClient

  await expect(
    setConfigEntry('subscription.codex.monthly_usd', 'not-a-price', 'user', undefined, client),
  ).rejects.toThrow('value must be a non-negative number')
  await expect(
    setConfigEntry('autonomy.preset', 'sometimes', 'user', undefined, client),
  ).rejects.toThrow('value must be one of')
  expect(calls).toEqual([])
})

test('named-space config set refuses success when its written row cannot be read back', async () => {
  const client = {
    putEntry: async (
      key: string,
      input: { scope: 'space'; environment: string; value: string },
    ) => ({
      key,
      ...input,
      rowVersion: 2,
      updatedAt: '2026-11-18T12:00:00.000Z',
    }),
    getEntry: async () => {
      throw new ConfigClientError('response', '/v1/config/entries/autonomy.preset', 404)
    },
  } as unknown as ConfigClient
  const remedy = `${PLATFORM_SLUG} config set autonomy.preset autonomous --space other`

  await expect(
    setConfigEntry('autonomy.preset', 'autonomous', 'space', undefined, client, {}, () => client, {
      destination: { destinationSpaceId: 'space-other' },
      spaceSlug: 'other',
    }),
  ).rejects.toThrow(`verify record access, then retry \`${remedy}\``)
})

test('display timezone validates before writing and a successful set refreshes the user cache', async () => {
  const root = mkdtempSync(join(tmpdir(), 'config-display-timezone-'))
  roots.push(root)
  const env = { HOME: root, BOTTEGA_STATE_HOME: join(root, 'state') }
  const calls: string[] = []
  const client = {
    whoami: async () => ({ personalSpaceId: 'space-personal', memberships: [] }),
    putEntry: async (key: string, input: { value: string }) => {
      calls.push(`${key}=${input.value}`)
      return {
        key,
        scope: 'user',
        environment: 'default',
        value: input.value,
        rowVersion: 1,
        updatedAt: '2026-11-15T12:00:00.000Z',
      }
    },
  } as unknown as ConfigClient

  await expect(
    setConfigEntry('display.timezone', 'Mars/Olympus', undefined, null, client, env),
  ).rejects.toThrow(
    `refusing display.timezone Mars/Olympus: not an IANA time zone\nrefusal: config.timezone-invalid\ncleared by: pass an IANA time zone, e.g. ${PLATFORM_SLUG} config set display.timezone America/New_York`,
  )
  expect(calls).toEqual([])

  await expect(
    setConfigEntry('display.timezone', 'America/New_York', undefined, null, client, env),
  ).resolves.toMatchObject({ home: 'user', row: { value: 'America/New_York' } })
  expect(readCachedDisplayTimezone(env)).toBe('America/New_York')
})

test('display timezone get treats an invalid hosted value as unset and clears the cache', async () => {
  const root = mkdtempSync(join(tmpdir(), 'config-invalid-display-timezone-'))
  roots.push(root)
  const env = { HOME: root, BOTTEGA_STATE_HOME: join(root, 'state') }
  writeCachedDisplayTimezone('America/New_York', env)
  const client = {
    getEntry: async () => ({
      key: 'display.timezone',
      scope: 'user',
      environment: 'default',
      value: 'Mars/Olympus',
      rowVersion: 1,
      updatedAt: '2026-11-15T12:00:00.000Z',
    }),
  } as unknown as ConfigClient

  await expect(getConfigEntry('display.timezone', undefined, client, env)).rejects.toThrow(
    'hosted user scope has no value for display.timezone',
  )
  expect(readCachedDisplayTimezone(env)).toBeNull()
})

test('display timezone cache failures warn without failing successful hosted set and get', async () => {
  const root = mkdtempSync(join(tmpdir(), 'config-display-cache-failure-'))
  roots.push(root)
  const stateFile = join(root, 'state-file')
  writeFileSync(stateFile, 'not a directory')
  const env = { HOME: root, BOTTEGA_STATE_HOME: stateFile }
  const row = {
    key: 'display.timezone',
    scope: 'user' as const,
    environment: 'default',
    value: 'America/New_York',
    rowVersion: 1,
    updatedAt: '2026-11-15T12:00:00.000Z',
  }
  const client = {
    whoami: async () => ({ personalSpaceId: 'space-personal', memberships: [] }),
    putEntry: async () => row,
    getEntry: async () => row,
  } as unknown as ConfigClient
  const warning = spyOn(console, 'error').mockImplementation(() => {})
  try {
    await expect(
      setConfigEntry('display.timezone', row.value, undefined, null, client, env),
    ).resolves.toMatchObject({ row: { value: row.value } })
    await expect(getConfigEntry('display.timezone', undefined, client, env)).resolves.toMatchObject(
      {
        value: row.value,
      },
    )
    expect(warning).toHaveBeenCalledTimes(2)
    expect(warning.mock.calls[0]?.[0]).toStartWith(
      'warning: could not refresh display time zone cache:',
    )
  } finally {
    warning.mockRestore()
  }
})

test('hosted autonomy get reports the machine value that outranks it locally', async () => {
  const root = mkdtempSync(join(tmpdir(), 'config-autonomy-shadow-'))
  roots.push(root)
  const env = { HOME: root, [CONFIG_HOME_ENV]: join(root, 'config') }
  const client = {
    getEntry: async () => ({
      key: 'autonomy.preset',
      environment: 'default',
      scope: 'user',
      value: 'manual',
      rowVersion: 1,
      updatedAt: '2026-10-29T00:00:00.000Z',
    }),
  } as unknown as ConfigClient
  await setConfigEntry('autonomy.preset', 'autonomous', 'machine', undefined, undefined, env)

  await expect(getConfigEntry('autonomy.preset', undefined, client, env)).resolves.toMatchObject({
    value: 'manual',
    source: 'user',
    outrankingMachineValue: 'autonomous',
  })
})
const emptyTyped: TypedRotation = { list: async () => [], reseal: async () => false }

test('machine revoke rotates through the shared rotation operation', async () => {
  const fixture = await rotationFixture(roots, null)
  await expect(
    machineRevoke(fixture.otherKeyId, fixture.client, undefined, emptyTyped),
  ).resolves.toEqual({
    resealed: [],
    credentialDeleted: true,
  })
  expect(fixture.created).toHaveLength(1)
  expect(fixture.retired).toEqual(['01990000-0000-7000-8000-000000000003'])
})

test('machine revoke reports a missing machine credential after deleting the revoked key id', async () => {
  const fixture = await rotationFixture(roots, null, false, false, false, false, false, false)
  await expect(
    machineRevoke(fixture.otherKeyId, fixture.client, undefined, emptyTyped),
  ).resolves.toEqual({
    resealed: [],
    credentialDeleted: false,
  })
  expect(fixture.recordCallOrder).toContain(`deleteMachineCredential:${fixture.otherKeyId}`)
})

test('machine revoke appends and remembers a verified trust log revocation before record revoke', async () => {
  const fixture = await rotationFixture(roots, null, false, false, false, true)
  await machineRevoke(fixture.otherKeyId, fixture.client, undefined, emptyTyped)

  const appended = fixture.appendedTrustLogEntry()
  expect(decodeTrustLogEntry(appended!).body).toEqual({ kind: 'revoke', keyId: fixture.otherKeyId })
  const state = verifyTrustLog([...fixture.trustLog, appended!], { spaceId: fixture.spaceId })
  expect(state.keys.has(fixture.otherKeyId)).toBe(false)
  expect(readRememberedTrustLogHead(fixture.spaceId)).toEqual(trustLogEntryHash(appended!))
  expect(fixture.recordCallOrder).toEqual([
    'appendTrustLogEntry',
    'revokeMachineKey',
    `deleteMachineCredential:${fixture.otherKeyId}`,
  ])
})

test('machine revoke converges the trust log when the record already shows the key revoked', async () => {
  const fixture = await rotationFixture(
    roots,
    '2026-06-01T00:00:00.000Z',
    false,
    false,
    false,
    true,
  )
  await machineRevoke(fixture.otherKeyId, fixture.client, undefined, emptyTyped)

  expect(decodeTrustLogEntry(fixture.appendedTrustLogEntry()!).body).toEqual({
    kind: 'revoke',
    keyId: fixture.otherKeyId,
  })
})

test('machine revoke resumes re-sealing older rows without creating another data key', async () => {
  const fixture = await rotationFixture(roots, '2025-06-01T00:00:00.000Z', true)
  await expect(
    machineRevoke(fixture.otherKeyId, fixture.client, undefined, emptyTyped),
  ).resolves.toEqual({
    resealed: ['space:default:TOKEN'],
    credentialDeleted: true,
  })
  expect(fixture.created).toEqual([])
  expect(fixture.retired).toEqual(['01990000-0000-7000-8000-000000000003'])
  expect(fixture.putSecretDestinations).toEqual([
    { destinationSpaceId: fixture.spaceId, projectId: null },
  ])
})

test('rotation reads and writes space and project-bound rows in their own slots', async () => {
  const fixture = await rotationFixture(roots, '2025-06-01T00:00:00.000Z', true, true)
  await machineRevoke(fixture.otherKeyId, fixture.client, undefined, emptyTyped)

  expect(fixture.secrets()).toEqual([
    expect.objectContaining({ projectId: null, dekId: fixture.current().id, rowVersion: 2 }),
    expect.objectContaining({
      projectId: '01990000-0000-7000-8000-000000000005',
      dekId: fixture.current().id,
      rowVersion: 2,
    }),
  ])
})

test('machine trust after a newer revocation rotates once and does not duplicate its wrap', async () => {
  const fixture = await rotationFixture(roots, '2026-06-01T00:00:00.000Z')
  await machineTrust(
    fixture.recipientKeyId,
    fixture.recipientPublicKey,
    'recipient',
    { spaceId: fixture.spaceId, slug: 'fixture' },
    fixture.client,
    process.env,
    emptyTyped,
  )
  expect(fixture.created).toHaveLength(1)
  expect(fixture.current().version).toBe(2)
  expect(fixture.retired).toEqual(['01990000-0000-7000-8000-000000000003'])
  expect(
    fixture.current().wraps.filter((wrap) => wrap.recipientKeyId === fixture.recipientKeyId),
  ).toHaveLength(1)
})

test('machine trust names machine approve when an anchored log omits the target key', async () => {
  const fixture = await rotationFixture(roots, null, false, false, false, true)

  await expect(
    machineTrust(
      fixture.recipientKeyId,
      fixture.recipientPublicKey,
      'recipient',
      { spaceId: fixture.spaceId, slug: 'fixture' },
      fixture.client,
    ),
  ).rejects.toThrow(
    `the space's machine trust log does not list ${fixture.recipientKeyId}\nrefusal: config.key-not-in-trust-log\ncleared by: on that machine run \`${PLATFORM_SLUG} machine join --space fixture\`, then on a machine the trust log already trusts run \`${PLATFORM_SLUG} machine approve <code> --space fixture\` with the code it prints`,
  )
  expect((await readTrustList())[fixture.recipientKeyId]).toBeUndefined()
})

type RotationFixture = Awaited<ReturnType<typeof rotationFixture>>

function trustRecipient(
  fixture: RotationFixture,
  overrides: Partial<ConfigClient> = {},
  keyId = fixture.recipientKeyId,
) {
  return machineTrust(
    keyId,
    fixture.recipientPublicKey,
    'recipient',
    { spaceId: fixture.spaceId, slug: 'fixture' },
    { ...fixture.client, ...overrides },
    process.env,
    emptyTyped,
  )
}

test.each([
  ['revoked', 'config.machine-key-revoked'],
  ['unregistered', 'is not registered'],
  ['mismatched', 'does not match public key'],
])('machine trust refuses a %s key before any write', async (state, message) => {
  const fixture = await rotationFixture(roots, '2026-06-01T00:00:00.000Z')
  const machines = await fixture.client.listMachineKeys()
  const listed = machines.flatMap((machine) => {
    if (machine.keyId !== fixture.recipientKeyId) return [machine]
    if (state === 'unregistered') return []
    return [state === 'revoked' ? { ...machine, revokedAt: '2026-06-02T00:00:00.000Z' } : machine]
  })
  const keyId = state === 'mismatched' ? fixture.otherKeyId : fixture.recipientKeyId
  const pinned = await readTrustList()

  await expect(
    trustRecipient(fixture, { listMachineKeys: async () => listed }, keyId),
  ).rejects.toThrow(message)
  expect(await readTrustList()).toEqual(pinned)
  expect(fixture.created).toEqual([])
  expect(fixture.addWrapDestinations).toEqual([])
})

test.each(['revoked', 'unregistered'])(
  'machine trust on a %s machine refuses before any write',
  async (state) => {
    const fixture = await rotationFixture(roots, null)
    const pinned = await readTrustList()
    const localId = await machineKeyId(readMachineKey()!.publicKey)
    const listed = (await fixture.client.listMachineKeys()).flatMap((machine) => {
      if (machine.keyId !== localId) return [machine]
      return state === 'revoked' ? [{ ...machine, revokedAt: '2026-06-02T00:00:00.000Z' }] : []
    })

    await expect(
      trustRecipient(fixture, { listMachineKeys: async () => listed }),
    ).rejects.toBeInstanceOf(HostedOpenError)
    expect(await readTrustList()).toEqual(pinned)
    expect(fixture.created).toEqual([])
    expect(fixture.addWrapDestinations).toEqual([])
  },
)

test('machine trust replaces no data key that this machine cannot open', async () => {
  const fixture = await rotationFixture(roots, '2026-06-01T00:00:00.000Z')
  fixture.current().wraps.splice(0)
  const pinned = await readTrustList()
  await expect(trustRecipient(fixture)).rejects.toBeInstanceOf(HostedOpenError)
  expect(await readTrustList()).toEqual(pinned)
  expect(fixture.created).toEqual([])
})

test('machine trust counts an existing wrap only when its sender is trusted', async () => {
  const fixture = await rotationFixture(roots, null)
  const wrap = { recipientKeyId: fixture.recipientKeyId, enc: '', ciphertext: '' }
  fixture.current().wraps.push({ ...wrap, senderKeyId: 'untrusted-sender' })
  expect((await trustRecipient(fixture)).added).toBe(1)
  expect((await trustRecipient(fixture)).added).toBe(0)
  expect(fixture.addWrapDestinations).toEqual([fixture.spaceId])
})

test('machine trust surfaces a data key read failure other than a missing key', async () => {
  const fixture = await rotationFixture(roots, null)
  const currentDataKey = async () => {
    throw new ConfigClientError('response', '/v1/config/data-keys/current', 503)
  }
  await expect(trustRecipient(fixture, { currentDataKey })).rejects.toBeInstanceOf(
    ConfigClientError,
  )
})

test('machine trust refuses a user who differs from the supplied environment pin before writes', async () => {
  const fixture = await rotationFixture(roots, '2026-06-01T00:00:00.000Z')
  const env = { BOTTEGA_CONFIG_HOME: join(roots.at(-1)!, 'other-pin'), BOTTEGA_KEYSTORE: 'file' }
  writeMachineKey(readMachineKey()!, env)
  const userId = '01990000-0000-7000-8000-000000000009'
  writeHostedConfigIdentity({ spaceId: fixture.spaceId, userId }, env)

  await expect(
    machineTrust(
      fixture.recipientKeyId,
      fixture.recipientPublicKey,
      'recipient',
      { spaceId: fixture.spaceId, slug: 'fixture' },
      fixture.client,
      env,
      emptyTyped,
    ),
  ).rejects.toThrow(pinnedUserMismatchRemedy(userId, hostedConfigSpacePath(env)))
  expect(await readTrustList(env)).toEqual({})
  expect(fixture.created).toEqual([])
  expect(fixture.addWrapDestinations).toEqual([])
})

test('machine trust rotation keeps a selected-space user secret bound to its user', async () => {
  const fixture = await rotationFixture(roots, '2026-06-01T00:00:00.000Z', true, false, true)
  await machineTrust(
    fixture.recipientKeyId,
    fixture.recipientPublicKey,
    'recipient',
    { spaceId: fixture.spaceId, slug: 'fixture' },
    fixture.client,
    process.env,
    emptyTyped,
  )
  const row = fixture.secrets()[0]!
  const machine = readMachineKey()!
  const machineId = await machineKeyId(machine.publicKey)
  const key = fixture.current()
  expect(key.version).toBe(3)
  expect(row).toMatchObject({ dekId: key.id, rowVersion: 2, scope: 'user' })
  expect(fixture.retired).toContain('01990000-0000-7000-8000-000000000003')
  const wrap = key.wraps.find((candidate) => candidate.recipientKeyId === machineId)!
  const sender = (await readTrustList())[wrap.senderKeyId]!
  const dek = await unwrapDataKey({
    enc: Buffer.from(wrap.enc, 'base64url'),
    ciphertext: Buffer.from(wrap.ciphertext, 'base64url'),
    wrapContext: { spaceId: fixture.spaceId, dekId: key.id, dekVersion: key.version },
    recipientPrivateKey: machine.privateKey,
    senderPublicKey: Buffer.from(sender.public_key, 'base64url'),
    trustedSenderKeyIds: new Set([wrap.senderKeyId]),
  })
  expect(
    new TextDecoder().decode(
      openValue({
        envelope: Buffer.from(row.envelope, 'base64url'),
        dek,
        valueContext: {
          spaceId: fixture.spaceId,
          userId: '01990000-0000-7000-8000-000000000002',
          keyName: row.key,
          environment: row.environment,
          dekId: row.dekId,
          rowVersion: row.rowVersion,
        },
      }),
    ),
  ).toBe('resume-me')
})

test('entry writes and deletes name their destination space and pass explicit row versions without a prior read', async () => {
  const writes: unknown[] = []
  const client = {
    getEntry: async () => {
      throw new Error('unexpected read')
    },
    putEntry: async (key: string, input: unknown, destination: unknown) => {
      writes.push(['put', key, input, destination])
      return { key }
    },
    deleteEntry: async (key: string, input: unknown, destination: unknown) => {
      writes.push(['delete', key, input, destination])
      return { deleted: true }
    },
  } as unknown as ConfigClient

  const destination = { destinationSpaceId: 'space-1' }
  await setConfigEntry('autonomy.preset', 'guided', 'user', 4, client, process.env, () => client, {
    destination,
  })
  await deleteEntry('autonomy.stage.review', 'user', 7, client, destination)

  expect(writes).toEqual([
    [
      'put',
      'autonomy.preset',
      {
        scope: 'user',
        environment: 'default',
        value: 'guided',
        expectedRowVersion: 4,
      },
      { destinationSpaceId: 'space-1' },
    ],
    [
      'delete',
      'autonomy.stage.review',
      {
        scope: 'user',
        environment: 'default',
        expectedRowVersion: 7,
      },
      { destinationSpaceId: 'space-1' },
    ],
  ])
})

test('a hosted ship-to write removes the stored alias with its own row version', async () => {
  const writes: unknown[] = []
  const client = {
    getEntry: async (key: string) => ({ key, rowVersion: 9 }),
    putEntry: async (key: string, input: unknown, destination: unknown) => {
      writes.push(['put', key, input, destination])
      return { key }
    },
    deleteEntry: async (key: string, input: unknown, destination: unknown) => {
      writes.push(['delete', key, input, destination])
      return { deleted: true }
    },
  } as unknown as ConfigClient

  const destination = { destinationSpaceId: 'space-1' }
  await setConfigEntry(
    'autonomy.ship-to',
    'production',
    'user',
    null,
    client,
    process.env,
    () => client,
    { destination },
  )

  expect(writes.at(-1)).toEqual([
    'delete',
    'autonomy.release',
    { scope: 'user', environment: 'default', expectedRowVersion: 9 },
    destination,
  ])
})

test('machine init backs up and replaces a revoked local identity before registering', async () => {
  const root = mkdtempSync(join(tmpdir(), 'machine-init-revoked-'))
  roots.push(root)
  const env = { BOTTEGA_CONFIG_HOME: root, BOTTEGA_KEYSTORE: 'file' }
  const spaceId = '01990000-0000-7000-8000-000000000031'
  const userId = '01990000-0000-7000-8000-000000000032'
  const registrations: string[] = []
  let revokedKeyId: string | null = null
  const client = {
    whoami: async () => ({ user: { id: userId }, activeSpaceId: spaceId }),
    listMachineKeys: async () =>
      revokedKeyId ? [{ keyId: revokedKeyId, revokedAt: '2026-11-03T00:00:00.000Z' }] : [],
    registerMachineKey: async (keyId: string) => {
      registrations.push(keyId)
      return { userId }
    },
  } as unknown as ConfigClient

  const oldKeyId = await machineInit(spaceId, 'fixture', client, env)
  const oldPrivateKey = readMachineKey(env)?.privateKey
  const oldSigningPrivateKey = machineSigningKey.readMachineSigningKey(env)?.privateKey
  revokedKeyId = oldKeyId
  const newKeyId = await machineInit(spaceId, 'fixture', client, env)

  expect(newKeyId).not.toBe(oldKeyId)
  expect(readMachineKey(env)?.privateKey).not.toEqual(oldPrivateKey)
  expect(machineSigningKey.readMachineSigningKey(env)?.privateKey).not.toEqual(oldSigningPrivateKey)
  expect(readFileSync(join(root, 'machine-key-revoked', oldKeyId), 'utf8').trim()).toBe(
    Buffer.from(oldPrivateKey!).toString('base64url'),
  )
  expect(
    readFileSync(join(root, 'machine-key-revoked', `${oldKeyId}.signing`), 'utf8').trim(),
  ).toBe(Buffer.from(oldSigningPrivateKey!).toString('base64url'))
  expect(registrations).toEqual([oldKeyId, newKeyId])
  expect(Object.keys(await readTrustList(env))).toEqual([newKeyId])
})

test('machine init proves possession exactly once only when registration is unowned', async () => {
  const root = mkdtempSync(join(tmpdir(), 'machine-init-claim-'))
  roots.push(root)
  const env = { BOTTEGA_CONFIG_HOME: root, BOTTEGA_KEYSTORE: 'file' }
  const spaceId = '01990000-0000-7000-8000-000000000011'
  const userId = '01990000-0000-7000-8000-000000000012'
  const sender = await generateMachineKeyPair()
  const nonce = crypto.getRandomValues(new Uint8Array(KEY_SIZE))
  const calls: string[] = []
  let registeredOwner: string | null = null
  let registeredKeyId: string | null = null
  const client = {
    whoami: async () => ({ user: { id: userId }, activeSpaceId: spaceId }),
    listMachineKeys: async () =>
      registeredKeyId ? [{ keyId: registeredKeyId, revokedAt: null }] : [],
    registerMachineKey: async (keyId: string) => {
      registeredKeyId = keyId
      return { userId: registeredOwner }
    },
    createMachineKeyClaimChallenge: async (keyId: string) => {
      calls.push('challenge')
      const recipient = readMachineKey(env)
      if (!recipient) throw new Error('test machine key was not stored')
      const sealed = await sealClaimChallenge({
        nonce,
        spaceId,
        keyId,
        senderPrivateKey: sender.privateKey,
        senderPublicKey: sender.publicKey,
        recipientPublicKey: recipient.publicKey,
      })
      return {
        challengeId: 'claim-a',
        enc: Buffer.from(sealed.enc).toString('base64url'),
        ciphertext: Buffer.from(sealed.ciphertext).toString('base64url'),
        senderPublicKey: Buffer.from(sender.publicKey).toString('base64url'),
      }
    },
    claimMachineKey: async (_keyId: string, challengeId: string, opened: string) => {
      calls.push('claim')
      expect(challengeId).toBe('claim-a')
      expect(new Uint8Array(Buffer.from(opened, 'base64url'))).toEqual(nonce)
      return { claimed: true as const }
    },
  } as unknown as ConfigClient

  await machineInit(spaceId, 'unowned', client, env)
  expect(calls).toEqual(['challenge', 'claim'])

  registeredOwner = userId
  await machineInit(spaceId, 'owned', client, env)
  expect(calls).toEqual(['challenge', 'claim'])
})

test('claim current machine key covers missing, unregistered, owned, and unowned registrations', async () => {
  const rootFor = () => {
    const root = mkdtempSync(join(tmpdir(), 'machine-current-claim-'))
    roots.push(root)
    return { BOTTEGA_CONFIG_HOME: root, BOTTEGA_KEYSTORE: 'file' }
  }
  let calls = 0
  await claimCurrentMachineKey(
    {
      listMachineKeys: async () => {
        calls += 1
        return []
      },
    } as unknown as ConfigClient,
    rootFor(),
  )
  expect(calls).toBe(0)

  const pair = await generateMachineKeyPair()
  const keyId = await machineKeyId(pair.publicKey)
  const env = rootFor()
  writeMachineKey(pair, env)
  const listed = (userId: string | null) => ({
    keyId,
    publicKey: Buffer.from(pair.publicKey).toString('base64url'),
    label: 'fixture',
    createdAt: '2026-11-03T00:00:00.000Z',
    revokedAt: null,
    userId,
  })

  await claimCurrentMachineKey({ listMachineKeys: async () => [] } as unknown as ConfigClient, env)
  await claimCurrentMachineKey(
    { listMachineKeys: async () => [listed('user-a')] } as unknown as ConfigClient,
    env,
  )

  const spaceId = '01990000-0000-7000-8000-000000000021'
  const sender = await generateMachineKeyPair()
  const nonce = crypto.getRandomValues(new Uint8Array(KEY_SIZE))
  const claimCalls: string[] = []
  await claimCurrentMachineKey(
    {
      listMachineKeys: async () => [listed(null)],
      whoami: async () => ({ user: { id: 'user-a' }, activeSpaceId: spaceId }),
      createMachineKeyClaimChallenge: async (recipientKeyId: string) => {
        claimCalls.push('challenge')
        const sealed = await sealClaimChallenge({
          nonce,
          spaceId,
          keyId: recipientKeyId,
          senderPrivateKey: sender.privateKey,
          senderPublicKey: sender.publicKey,
          recipientPublicKey: pair.publicKey,
        })
        return {
          challengeId: 'claim-b',
          enc: Buffer.from(sealed.enc).toString('base64url'),
          ciphertext: Buffer.from(sealed.ciphertext).toString('base64url'),
          senderPublicKey: Buffer.from(sender.publicKey).toString('base64url'),
        }
      },
      claimMachineKey: async (_keyId: string, challengeId: string, opened: string) => {
        claimCalls.push('claim')
        expect(challengeId).toBe('claim-b')
        expect(new Uint8Array(Buffer.from(opened, 'base64url'))).toEqual(nonce)
        return { claimed: true as const }
      },
    } as unknown as ConfigClient,
    env,
  )
  expect(claimCalls).toEqual(['challenge', 'claim'])
})

test('init confirmation names the home space slug, id and the pinning file', () => {
  const text = homeSpaceConfirmation('acme', 'space-1', { [CONFIG_HOME_ENV]: '/cfg' })
  expect(text).toContain('acme')
  expect(text).toContain('space-1')
  expect(text).toContain('/cfg/hosted-config-space')
})

test('named-space revoke refuses an older record before reading or writing keys', async () => {
  const fixture = await rotationFixture(roots, null)
  const who = await fixture.client.whoami()
  const guardedClient = {
    ...fixture.client,
    whoami: async () => ({
      ...who,
      memberships: [{ space_id: fixture.spaceId, slug: 'selected', permission: 'write' }],
    }),
    listMachineKeys: async () => {
      throw new Error('key access before capability check')
    },
    currentDataKey: async () => {
      throw new Error('key access before capability check')
    },
  }
  await expect(machineRevoke(fixture.otherKeyId, guardedClient, 'selected')).rejects.toThrow(
    'record server must be updated',
  )
  expect(fixture.recordCallOrder).toEqual([])
  expect(fixture.created).toEqual([])
})
