import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type ConfigClient, ConfigClientError } from '../../../shared/config-client.ts'
import type { CredentialMachine } from '../../../shared/credential-machine-trust.ts'
import {
  machineApproveAllSpacesCommand,
  machineApproveCommand,
} from '../../../shared/credential-machine-trust.ts'
import { machineKeyId } from '../../../shared/machine-key-id.ts'
import { pinTrustedMachine } from '../../../shared/trust-list.ts'
import type { Project } from '../project/projects.ts'
import {
  credentialMachineTrustSpaceReport,
  joinStatusLines,
  machineJoinStatus,
} from './machine-join-status.ts'
import {
  type GatherProviderCredentialTrustDependencies,
  gatherProviderCredentialTrustFacts,
  withWrapState,
} from './provider-credential-trust.ts'
import { providerCredentialTrustNotices } from './provider-credential-trust-notice.ts'

const machine: CredentialMachine = { keyId: 'test-key', publicKey: new Uint8Array([1, 2, 3]) }
const agent = [{ enabled: true, provider: 'openrouter' }]
const spaces = ['alpha', 'beta', 'gamma', 'delta']
const project = (space: string) =>
  ({
    name: space,
    recordId: `project-${space}`,
    path: `/${space}`,
    stack: null,
    canon: false,
    retiredAt: null,
    settings: { space },
  }) as Project

// alpha: not registered; beta: registered, not trusted; gamma: unreadable; delta: revoked.
function fixtureClient(): ConfigClient {
  return {
    whoami: async () => ({
      user: { id: 'user-id' },
      activeSpaceId: 'id-alpha',
      memberships: spaces.map((slug) => ({
        space_id: `id-${slug}`,
        slug,
        permission: 'write',
      })),
    }),
    listMachineKeys: async ({ destinationSpaceId }: { destinationSpaceId: string }) => {
      if (destinationSpaceId === 'id-gamma') throw new Error('record returned 500')
      if (destinationSpaceId === 'id-beta')
        return [{ keyId: 'test-key', revokedAt: null, userId: 'user-id' }]
      if (destinationSpaceId === 'id-delta')
        return [{ keyId: 'test-key', revokedAt: '2026-01-01T00:00:00Z', userId: 'user-id' }]
      return []
    },
    readTrustLog: async () => [],
  } as unknown as ConfigClient
}

const deps = (): GatherProviderCredentialTrustDependencies => ({
  sessionToken: () => 'session',
  machine: () => machine,
  client: () => fixtureClient(),
})

test('join status lists every membership space in order and ends with the approver command', async () => {
  const status = await machineJoinStatus(deps())
  expect(status.allTrusted).toBe(false)
  const text = status.lines.join('\n')
  expect(text).toContain('space alpha: not registered, not trusted')
  expect(text).toContain('space beta: registered, not trusted')
  expect(text).toContain('space delta: revoked')
  expect(text).toContain('space gamma: unreadable: record returned 500')
  expect(text).not.toMatch(/space gamma: (empty|trusted)/)
  expect(status.lines.indexOf('space alpha: not registered, not trusted')).toBeLessThan(
    status.lines.findIndex((line) => line.startsWith('space beta')),
  )
  expect(status.lines.at(-1)).toBe(machineApproveAllSpacesCommand())
  expect(text).not.toContain('machine approve <code> --space')
})

test('join status reports trust only for the requested membership', async () => {
  const configHome = mkdtempSync(join(tmpdir(), 'join-status-'))
  const previous = process.env.BOTTEGA_CONFIG_HOME
  process.env.BOTTEGA_CONFIG_HOME = configHome
  try {
    const publicKey = new Uint8Array(32).fill(7)
    const keyId = await machineKeyId(publicKey)
    await pinTrustedMachine(keyId, publicKey, 'fixture')
    const client = fixtureClient()
    const listed: Array<string | undefined> = []
    const selected: ConfigClient = {
      ...client,
      listMachineKeys: async (destination: Parameters<ConfigClient['listMachineKeys']>[0]) => {
        listed.push(destination?.destinationSpaceId)
        if (destination?.destinationSpaceId === 'id-beta')
          return [
            {
              keyId,
              publicKey: Buffer.from(publicKey).toString('base64url'),
              signingPublicKey: null,
              label: 'fixture',
              createdAt: new Date(0).toISOString(),
              revokedAt: null,
              userId: 'user-id',
            },
          ]
        return client.listMachineKeys(destination)
      },
      currentDataKey: async () => ({
        id: 'fixture-data-key',
        version: 1,
        createdAt: new Date(0).toISOString(),
        retiredAt: null,
        wraps: [{ recipientKeyId: keyId, senderKeyId: keyId, enc: '', ciphertext: '' }],
      }),
    }
    const status = await machineJoinStatus(
      { ...deps(), machine: () => ({ keyId, publicKey }), client: () => selected },
      'beta',
    )
    expect(status).toEqual({ lines: ['space beta: trusted'], allTrusted: true })
    expect(listed).toEqual(['id-beta'])
  } finally {
    if (previous === undefined) delete process.env.BOTTEGA_CONFIG_HOME
    else process.env.BOTTEGA_CONFIG_HOME = previous
    rmSync(configHome, { recursive: true, force: true })
  }
})

test('join status refuses when signed out or when the account has no space', async () => {
  const out = await machineJoinStatus({ ...deps(), sessionToken: () => null })
  expect(out.allTrusted).toBe(false)
  expect(out.lines[0]).toContain('record sign-in --email <email>')
  const none = {
    ...fixtureClient(),
    whoami: async () => ({ user: { id: 'user-id' }, activeSpaceId: null, memberships: [] }),
  } as unknown as ConfigClient
  const empty = await machineJoinStatus({ ...deps(), client: () => none })
  expect(empty.allTrusted).toBe(false)
  expect(empty.lines.join('\n')).toContain('no record space')
})

test('status, doctor and setup plan name the same next commands for the same facts', async () => {
  const status = await machineJoinStatus(deps())
  const doctorFacts = await gatherProviderCredentialTrustFacts(agent, spaces.map(project), deps())
  expect(doctorFacts.map((fact) => fact.space).sort()).toEqual([...spaces].sort())
  const notices = providerCredentialTrustNotices(doctorFacts)
  for (const fact of doctorFacts) {
    const report = credentialMachineTrustSpaceReport(fact)
    const notice = notices.find((candidate) =>
      `${candidate.message} ${candidate.fix}`.includes(`space ${fact.space}`),
    )
    expect(report.steps.length).toBeGreaterThan(0)
    expect(notice).toBeDefined()
    const noticeText = `${notice?.message}; ${notice?.fix}`
    let from = 0
    for (const step of report.steps) {
      const at = noticeText.indexOf(step, from)
      expect(at).toBeGreaterThanOrEqual(from)
      from = at
      expect(status.lines.some((line) => line.endsWith(step))).toBe(true)
    }
  }
})

test('an account-level failure is one message, never a space named after the failure', async () => {
  const noKey = await machineJoinStatus({ ...deps(), machine: () => null })
  expect(noKey.allTrusted).toBe(false)
  expect(noKey.lines).toHaveLength(1)
  expect(noKey.lines[0]).toContain('machine config machine init --space <slug>')
  const throwing = await machineJoinStatus({
    ...deps(),
    sessionToken: () => {
      throw new Error('keychain locked')
    },
  })
  expect(throwing.lines).toHaveLength(1)
  expect(throwing.lines[0]).toContain('keychain locked')
})

test('status lines report all trusted only when every space is trusted and list no approver', () => {
  const checked = (space: string, trusted: boolean) =>
    ({
      status: 'checked',
      registered: true,
      revoked: false,
      trusted,
      ownedByAnotherUser: false,
      space,
      keyId: 'k',
      publicKey: 'p',
    }) as const
  const all = joinStatusLines([checked('a', true), checked('b', true)])
  expect(all).toEqual({ lines: ['space a: trusted', 'space b: trusted'], allTrusted: true })
  const some = joinStatusLines([checked('a', true), checked('b', false)])
  expect(some.allTrusted).toBe(false)
  expect(some.lines.at(-1)).toBe(machineApproveCommand('b'))
})

test('a trusted machine with no data-key wrap is not reported as trusted', () => {
  const unwrapped = {
    status: 'checked',
    registered: true,
    revoked: false,
    trusted: true,
    wrapped: false,
    ownedByAnotherUser: false,
    space: 'a',
    keyId: 'k',
    publicKey: 'p',
  } as const
  const status = joinStatusLines([unwrapped])
  expect(status.allTrusted).toBe(false)
  expect(status.lines[0]).toBe('space a: trusted, but no data key is wrapped for this machine')
  expect(status.lines.at(-1)).toBe(machineApproveCommand('a'))
  expect(joinStatusLines([{ ...unwrapped, wrapped: true }]).allTrusted).toBe(true)
  expect(joinStatusLines([{ ...unwrapped, wrapped: undefined }]).allTrusted).toBe(true)
})

test('wrap state: a wrap, no wrap and no data key at all are read; other failures stay unreadable', async () => {
  const trusted = {
    status: 'checked',
    registered: true,
    revoked: false,
    trusted: true,
    ownedByAnotherUser: false,
    space: 'a',
    keyId: 'k',
    publicKey: 'p',
  } as const
  const client = (read: () => Promise<{ wraps: unknown[] }>) =>
    ({ currentDataKey: read }) as unknown as ConfigClient
  const wrapped = await withWrapState(
    client(async () => ({ wraps: [{}] })),
    'id',
    trusted,
  )
  expect(wrapped).toMatchObject({ wrapped: true })
  const none = await withWrapState(
    client(async () => ({ wraps: [] })),
    'id',
    trusted,
  )
  expect(none).toMatchObject({ wrapped: false })
  const missing = await withWrapState(
    client(async () => {
      throw new ConfigClientError('response', '/v1/config/data-keys/current', 404, {
        error: 'data key not found',
      })
    }),
    'id',
    trusted,
  )
  expect(missing).toMatchObject({ wrapped: false })
  const broken = await withWrapState(
    client(async () => {
      throw new Error('record returned 500')
    }),
    'id',
    trusted,
  )
  expect(broken).toMatchObject({ status: 'could-not-check' })
})
