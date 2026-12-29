import { describe, expect, test } from 'bun:test'
import { ed25519 } from '@noble/curves/ed25519.js'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { NetworkProvider } from '../../../shared/machine-config.ts'
import type { SerializedSshHostEntry } from '../../../shared/ssh-host-entry.ts'
import type { TrustState } from '../../../shared/trust-log.ts'
import { type SshLogin, signSshHostEntry, type UnsignedSshHostEntry } from './ssh-entry.ts'
import {
  bestEffortPublishCurrentMachineSshHost,
  type PublishDependencies,
  publishCurrentMachineSshHost,
} from './ssh-publish.ts'

const spaceId = '01990000-0000-7000-8000-000000000001'
const machineId = '01990000-0000-7000-8000-000000000201'
const hostId = '01990000-0000-7000-8000-000000000101'
const signer = '_23456789012345678901-'
const privateKey = new Uint8Array(32).fill(7)
const signing = { privateKey, publicKey: ed25519.getPublicKey(privateKey) }
const bottegaLogin: SshLogin = {
  kind: PLATFORM_SLUG,
  user: 'shmuel',
  default: true,
  allowedMachineIds: 'all' as const,
  approval: 'none' as const,
}

function trust(trusted = true): TrustState {
  return {
    head: new Uint8Array(32),
    revoked: new Map(),
    recoveryPublicKey: new Uint8Array(32),
    keys: new Map(
      trusted
        ? [
            [
              signer,
              {
                keyId: signer,
                publicKey: new Uint8Array(32),
                signingPublicKey: signing.publicKey,
                label: 'machine',
              },
            ],
          ]
        : [],
    ),
  }
}

function unsigned(overrides: Partial<UnsignedSshHostEntry> = {}): UnsignedSshHostEntry {
  return {
    id: hostId,
    spaceId,
    machineId,
    name: 'machine-new',
    addresses: [{ network: 'public', host: 'host.example', port: 22 }],
    logins: [bottegaLogin],
    sshPublicKey: 'ssh-ed25519 QUFBQQ==',
    hostKey: 'ssh-ed25519 QkJCQg==',
    tunnelPublicKeys: [],
    wakeProvider: null,
    signer,
    signedAt: 100,
    ...overrides,
  }
}

function stored(entry: UnsignedSshHostEntry): SerializedSshHostEntry {
  const signed = signSshHostEntry(entry, privateKey)
  return { ...signed, signature: Buffer.from(signed.signature).toString('base64url') }
}

function fixture(
  options: {
    existing?: SerializedSshHostEntry
    now?: number
    trusted?: boolean
    provider?: NetworkProvider
    providerAddress?: string | null
    listError?: Error
    name?: string
    former?: string[]
  } = {},
): { deps: PublishDependencies; writes: SerializedSshHostEntry[] } {
  const writes: SerializedSshHostEntry[] = []
  const provider = options.provider ?? ''
  return {
    writes,
    deps: {
      client: {
        whoami: async () => ({ personalSpaceId: spaceId }) as never,
        listSshHosts: async () => {
          if (options.listError) throw options.listError
          return { hosts: options.existing ? [options.existing] : [], nextCursor: null }
        },
        writeSshHost: async (entry) => {
          writes.push(entry)
          return { ok: true }
        },
      },
      env: {},
      now: () => options.now ?? 200,
      user: () => 'shmuel',
      machineKey: () => 'ssh-ed25519 QUFBQQ==',
      tunnelKey: () => 'ssh-ed25519 VFRUVA==',
      hostKey: () => 'ssh-ed25519 QkJCQg==',
      providerAddress: () => options.providerAddress ?? null,
      identity: () => ({
        id: machineId,
        shortName: options.name ?? 'machine-new',
        formerShortNames: options.former ?? [],
      }),
      signingKey: () => signing,
      trustState: async () => trust(options.trusted ?? true),
      machineValue: (key) => {
        if (key === 'machine.network.provider') return provider
        if (key === 'machine.ssh.addresses') return 'public=host.example'
        return ''
      },
    },
  }
}

describe('current machine SSH host publication', () => {
  test('best-effort publication returns structured outcomes and owns their messages', async () => {
    let calls = 0
    const waiting = await bestEffortPublishCurrentMachineSshHost(
      `${PLATFORM_SLUG} machine setup apply`,
      {
        sessionPresent: false,
        publish: async () => {
          calls += 1
          throw new Error('must not run')
        },
      },
    )
    expect(waiting).toEqual({
      status: 'waiting-for-sign-in',
      message: `SSH host publish waits for record sign-in; retry ${PLATFORM_SLUG} machine setup apply`,
    })
    expect(calls).toBe(0)

    const published = await bestEffortPublishCurrentMachineSshHost(
      `${PLATFORM_SLUG} machine update`,
      {
        publish: async () => ({
          status: 'published',
          name: 'machine-new',
          droppedUnverifiedLogins: true,
        }),
      },
    )
    expect(published).toEqual({
      status: 'published',
      message: 'SSH host machine-new: published; unverified logins were dropped',
    })

    const skipped = await bestEffortPublishCurrentMachineSshHost(
      `${PLATFORM_SLUG} machine update`,
      { publish: async () => Promise.reject(new Error('provider unavailable')) },
    )
    expect(skipped).toEqual({
      status: 'skipped',
      message: `SSH host publish skipped: provider unavailable; retry ${PLATFORM_SLUG} machine update`,
    })
  })

  test('first publish signs and writes one machine entry', async () => {
    const { deps, writes } = fixture()
    expect(await publishCurrentMachineSshHost(deps)).toEqual({
      status: 'published',
      name: 'machine-new',
      droppedUnverifiedLogins: false,
    })
    expect(writes).toHaveLength(1)
    expect(writes[0]).toMatchObject({ id: expect.any(String), machineId, name: 'machine-new' })
  })

  test('jsonb key reorder remains unchanged and is not signed or written again', async () => {
    const value = stored(unsigned({ signedAt: 100 }))
    const reordered = Object.fromEntries(Object.entries(value).reverse()) as SerializedSshHostEntry
    const { deps, writes } = fixture({ existing: reordered })
    expect(await publishCurrentMachineSshHost(deps)).toMatchObject({ status: 'unchanged' })
    expect(writes).toHaveLength(0)
  })

  test('rename reuses the machine row and preserves a verified external login', async () => {
    const external = {
      kind: 'external' as const,
      user: 'other',
      default: false,
      allowedMachineIds: 'all' as const,
      approval: 'none' as const,
    }
    const signedOld = stored(unsigned({ name: 'machine-old', logins: [bottegaLogin, external] }))
    const resolvedWithCurrentName = { ...signedOld, name: 'machine-new' }
    const { deps, writes } = fixture({
      existing: resolvedWithCurrentName,
      former: ['machine-old'],
    })
    await publishCurrentMachineSshHost(deps)
    expect(writes[0]).toMatchObject({ id: hostId, name: 'machine-new' })
    expect(writes[0]?.logins).toContainEqual(external)
  })

  test('publishing replaces every preserved login for the current user', async () => {
    const duplicate = { ...bottegaLogin, kind: 'external' as const, default: false }
    const { deps, writes } = fixture({
      existing: stored(unsigned({ logins: [bottegaLogin, duplicate] })),
    })
    await publishCurrentMachineSshHost(deps)
    expect(writes[0]?.logins).toEqual([bottegaLogin])
  })

  test('unverifiable own entry reuses its id but drops unverified logins and tunnel keys', async () => {
    const bad = stored(
      unsigned({
        logins: [
          bottegaLogin,
          { ...bottegaLogin, kind: 'external', user: 'unverified', default: false },
        ],
        tunnelPublicKeys: ['ssh-ed25519 Q0NDQw=='],
      }),
    )
    bad.signature = Buffer.alloc(64).toString('base64url')
    const { deps, writes } = fixture({ existing: bad })
    expect(await publishCurrentMachineSshHost(deps)).toMatchObject({
      status: 'published',
      droppedUnverifiedLogins: true,
    })
    expect(writes[0]).toMatchObject({ id: hostId, logins: [bottegaLogin], tunnelPublicKeys: [] })
  })

  test('clock behind refuses without writing', async () => {
    const { deps, writes } = fixture({
      existing: stored(unsigned({ signedAt: 300, hostKey: 'ssh-ed25519 Q0NDQw==' })),
      now: 300,
    })
    await expect(publishCurrentMachineSshHost(deps)).rejects.toThrow('clock is behind')
    expect(writes).toHaveLength(0)
  })

  test('trusting the signer clears the untrusted-signer refusal and update remedy', async () => {
    const refused = fixture({ trusted: false })
    await expect(publishCurrentMachineSshHost(refused.deps)).rejects.toThrow(
      'approve this machine in the personal space',
    )
    expect(refused.writes).toHaveLength(0)
    const cleared = fixture({ trusted: true })
    await expect(publishCurrentMachineSshHost(cleared.deps)).resolves.toMatchObject({
      status: 'published',
    })
  })

  test('provider with no address leaves the current entry unwritten', async () => {
    const { deps, writes } = fixture({ provider: 'tailscale', providerAddress: null })
    await expect(publishCurrentMachineSshHost(deps)).rejects.toThrow('ran but returned no address')
    expect(writes).toHaveLength(0)
  })

  test('an unknown network provider is refused instead of treated as empty', async () => {
    const { deps, writes } = fixture()
    deps.machineValue = (key) => (key === 'machine.network.provider' ? 'unknown' : '')
    await expect(publishCurrentMachineSshHost(deps)).rejects.toThrow(
      'invalid machine.network.provider "unknown": expected empty or tailscale',
    )
    expect(writes).toHaveLength(0)
  })

  test('a missing machine short name names the command that sets it', async () => {
    const { deps, writes } = fixture({ name: '' })
    await expect(publishCurrentMachineSshHost(deps)).rejects.toThrow(
      `${PLATFORM_SLUG} machine rename --short-name <name>`,
    )
    expect(writes).toHaveLength(0)

    const cleared = fixture({ name: 'machine-new' })
    await expect(publishCurrentMachineSshHost(cleared.deps)).resolves.toMatchObject({
      status: 'published',
      name: 'machine-new',
    })
    expect(cleared.writes).toHaveLength(1)
  })

  test('server without the SSH host route reports the route failure and never writes', async () => {
    const { deps, writes } = fixture({ listError: new Error('record request failed (404)') })
    await expect(publishCurrentMachineSshHost(deps)).rejects.toThrow('404')
    expect(writes).toHaveLength(0)
  })
})

test('publishes the current tunnel key once and clears it with the last named declaration', async () => {
  const key = 'ssh-ed25519 Q0NDQw=='
  const withNamedTunnel = (deps: PublishDependencies) => {
    const machineValue = deps.machineValue
    deps.machineValue = (setting) =>
      setting === 'machine.tunnels' ? 'box:1081' : machineValue(setting)
    deps.tunnelKey = () => key
  }
  const first = fixture()
  withNamedTunnel(first.deps)
  expect(await publishCurrentMachineSshHost(first.deps)).toMatchObject({ status: 'published' })
  const published = first.writes[0]!
  expect(published.tunnelPublicKeys).toEqual([key])
  const unchanged = fixture({ existing: published, now: 300 })
  withNamedTunnel(unchanged.deps)
  expect(await publishCurrentMachineSshHost(unchanged.deps)).toMatchObject({ status: 'unchanged' })
  expect(unchanged.writes).toEqual([])
  const removed = fixture({ existing: published, now: 300 })
  expect(await publishCurrentMachineSshHost(removed.deps)).toMatchObject({ status: 'published' })
  expect(removed.writes[0]?.tunnelPublicKeys).toEqual([])
})
