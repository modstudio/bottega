import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { STATE_HOME_ENV } from '../../../shared/state-directory.ts'
import type { ListedSshHost } from './ssh-list.ts'
import { bestEffortRefreshSshFiles, refreshSshFiles } from './ssh-refresh.ts'

test('a second refresh skips and a refused record leaves every file unchanged', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ssh-refresh-'))
  try {
    const env = { HOME: home, [STATE_HOME_ENV]: join(home, 'state') }
    const directory = join(home, '.ssh')
    mkdirSync(directory)
    const files = [
      'config',
      'authorized_keys',
      `${PLATFORM_SLUG}_hosts`,
      `known_hosts_${PLATFORM_SLUG}`,
    ]
    for (const name of files) writeFileSync(join(directory, name), name)
    const pending = Promise.withResolvers<ListedSshHost[]>()
    const options = {
      env,
      list: () => pending.promise,
      identity: () => ({ id: 'local', user: 'operator' }),
      platformBin: '/opt/example/bin/platform',
    }
    const refresh = refreshSshFiles(options)
    expect(await refreshSshFiles(options)).toEqual({ status: 'busy' })
    pending.resolve([
      {
        status: 'refused',
        spaceId: '10000000-0000-4000-8000-000000000001',
        sshPublicKey: null,
        hostKey: 'ssh-ed25519 AAAA',
        addresses: [],
        logins: [],
        wakeProvider: null,
        tunnelPublicKeys: [],
        signature: '',
        signedAt: 1,
        signer: '',
        id: 'peer',
        name: 'remote',
        machineId: null,
        reason: 'invalid-signature',
      },
    ])
    await expect(refresh).rejects.toThrow('remote refused: invalid-signature')
    for (const name of files) expect(readFileSync(join(directory, name), 'utf8')).toBe(name)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('the scheduled refresh reports a failure and stays quiet about a standing condition', async () => {
  const standing = async () => ({
    status: 'refreshed' as const,
    collisions: ['example-peer'],
    omitted: [],
  })
  const failing = async () => {
    throw new Error('record unreachable')
  }
  const busy = async () => ({ status: 'busy' as const })
  const run = (refresh: typeof refreshSshFiles, failuresOnly: boolean) =>
    bestEffortRefreshSshFiles({ sessionPresent: true, failuresOnly, refresh })
  expect(await run(standing, false)).toContain('hand-written entries kept for example-peer')
  expect(await run(standing, true)).toBeNull()
  expect(await run(failing, true)).toContain('record unreachable')
  expect(await run(busy, true)).toContain('another refresh is running')
})

test('an own entry without the running user’s product login leaves all files unchanged', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ssh-refresh-login-'))
  try {
    const env = { HOME: home, [STATE_HOME_ENV]: join(home, 'state') }
    const directory = join(home, '.ssh')
    mkdirSync(directory)
    const files = {
      config: 'Host manual\r\n  HostName 192.0.2.10',
      authorized_keys: [
        'ssh-ed25519 AAAA',
        `# >>> ${PLATFORM_SLUG} ssh`,
        'from="192.0.2.21" ssh-ed25519 BBBB',
        `# <<< ${PLATFORM_SLUG} ssh`,
      ].join('\n'),
      [`${PLATFORM_SLUG}_hosts`]: 'existing host config\n',
      [`known_hosts_${PLATFORM_SLUG}`]: 'existing pinned keys\n',
    }
    for (const [name, contents] of Object.entries(files))
      writeFileSync(join(directory, name), contents)
    const id = '10000000-0000-4000-8000-000000000001'
    const own = {
      status: 'accepted',
      spaceId: id,
      id,
      machineId: id,
      name: 'local-box',
      addresses: [{ network: 'public', host: '192.0.2.20', port: 22 }],
      logins: [
        {
          user: 'operator',
          kind: 'external',
          default: true,
          allowedMachineIds: 'all',
          approval: 'none',
        },
      ],
      sshPublicKey: 'ssh-ed25519 CCCC',
      hostKey: 'ssh-ed25519 DDDD',
      signedAt: 1,
      wakeProvider: null,
      tunnelPublicKeys: [],
      signer: '',
      signature: '',
    } satisfies ListedSshHost
    const result = await bestEffortRefreshSshFiles({
      sessionPresent: true,
      refresh: () =>
        refreshSshFiles({
          env,
          list: async () => [own],
          identity: () => ({ id, user: 'operator' }),
          platformBin: '/opt/example/bin/platform',
        }),
    })
    expect(result).toContain(`no ${PLATFORM_SLUG} SSH login for user operator`)
    expect(result).toContain(`retry ${PLATFORM_SLUG} machine update`)
    for (const [name, contents] of Object.entries(files))
      expect(readFileSync(join(directory, name))).toEqual(Buffer.from(contents))
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('a refresh from a linked worktree is refused before any file is written', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ssh-refresh-worktree-'))
  try {
    const gitDirectory = join(home, 'main', '.git', 'worktrees', 'topic')
    const linked = join(home, 'topic')
    mkdirSync(gitDirectory, { recursive: true })
    mkdirSync(linked)
    writeFileSync(join(gitDirectory, 'commondir'), '../..\n')
    writeFileSync(join(linked, '.git'), `gitdir: ${gitDirectory}\n`)
    const env = { HOME: home, [STATE_HOME_ENV]: join(home, 'state') }
    await expect(
      refreshSshFiles({ env, installRoot: linked, list: async () => [] }),
    ).rejects.toThrow(`from linked worktree ${linked}`)
    expect(existsSync(join(home, '.ssh'))).toBeFalse()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('refresh returns tunnel failures after writing SSH files and does not reconcile an unreadable record', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ssh-refresh-tunnels-'))
  const id = '10000000-0000-4000-8000-000000000001'
  const own = {
    status: 'accepted',
    spaceId: id,
    id,
    machineId: id,
    name: 'box',
    addresses: [],
    logins: [
      {
        user: 'operator',
        kind: PLATFORM_SLUG,
        default: true,
        allowedMachineIds: 'all',
        approval: 'none',
      },
    ],
    sshPublicKey: 'ssh-ed25519 AAAA',
    hostKey: 'ssh-ed25519 BBBB',
    signedAt: 1,
    wakeProvider: null,
    tunnelPublicKeys: [],
    signer: '',
    signature: '',
  } satisfies ListedSshHost
  const entries = [own]
  const config = join(home, '.ssh', 'config')
  let reconciliations = 0
  const opts = {
    env: { HOME: home, [STATE_HOME_ENV]: join(home, 'state') },
    identity: () => ({ id, user: 'operator' }),
    list: async () => entries,
    external: async () => [],
    platformBin: '/opt/example/bin/platform',
    reconcileTunnels: (async (_declaration, _deps, scope) => {
      reconciliations++
      expect(scope).toMatchObject({ kind: 'refresh', machineId: id })
      if (scope?.kind === 'refresh') expect(scope.entries).toBe(entries)
      expect(readFileSync(config, 'utf8')).toContain('Include')
      throw new Error('test tunnel refusal')
    }) satisfies NonNullable<
      NonNullable<Parameters<typeof refreshSshFiles>[0]>['reconcileTunnels']
    >,
  }
  try {
    await expect(refreshSshFiles(opts)).resolves.toMatchObject({
      status: 'refreshed',
      failures: ['SSH tunnel reconciliation: test tunnel refusal'],
    })
    const written = readFileSync(config)
    await expect(
      refreshSshFiles({
        ...opts,
        list: async () => {
          throw new Error('offline')
        },
      }),
    ).rejects.toThrow('offline')
    expect(readFileSync(config)).toEqual(written)
    expect(reconciliations).toBe(1)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
