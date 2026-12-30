import { expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { CONFIG_HOME_ENV } from '../../../shared/config-directory.ts'
import { systemdServicePath } from '../../../shared/service-path.ts'
import { STATE_HOME_ENV } from '../../../shared/state-directory.ts'
import type { ListedSshHost } from '../ssh/ssh-list.ts'
import {
  applySshTunnels,
  gatherSshTunnelPlanFact,
  type SshTunnelApplyDependencies,
} from './ssh-tunnels.ts'
import {
  parseTunnels,
  TUNNEL_PAC_SYSTEMD_UNIT,
  type TunnelDeclaration,
} from './ssh-tunnels-policy.ts'

const box: TunnelDeclaration = { kind: 'browser', name: 'box', localPort: 1081 }
const laptop: TunnelDeclaration = { kind: 'browser', name: 'laptop', localPort: 1082 }

async function fixture(platform: 'linux' | 'darwin') {
  const root = mkdtempSync(join(tmpdir(), `ssh-tunnels-${platform}-`))
  const stateRoot = join(root, 'state')
  const systemdDirectory = join(root, 'systemd')
  const launchdDirectory = join(root, 'launchd')
  await mkdir(stateRoot, { recursive: true })
  const commands: string[][] = []
  const loaded = new Set<string>()
  const deps: SshTunnelApplyDependencies = {
    platform,
    home: join(root, 'home'),
    stateRoot,
    systemdDirectory,
    launchdDirectory,
    uid: 501,
    which: (name) => `/bin/${name}`,
    loaded: (_kind, identity) => loaded.has(identity),
    listHosts: async () => [ownHost, boxHost, laptopHost],
    machineId: () => ownHost.machineId!,
    tunnelKey: (root) => {
      const privatePath = join(root, 'ssh-tunnels', 'id_ed25519')
      const created = !existsSync(privatePath)
      if (created) {
        mkdirSync(join(root, 'ssh-tunnels'), { recursive: true })
        writeFileSync(privatePath, 'test fixture')
        writeFileSync(`${privatePath}.pub`, 'ssh-ed25519 AAAA')
      }
      return { privatePath, publicKey: 'ssh-ed25519 AAAA', created }
    },
    run: (argv) => {
      commands.push(argv)
      const enableIndex = argv.indexOf('enable')
      if (enableIndex >= 0) loaded.add(argv.at(-1)!)
      if (argv[1] === 'bootstrap') loaded.add(argv.at(-1)!.split('/').at(-1)!.replace('.plist', ''))
      if (argv[1] === 'bootout' || argv.includes('disable'))
        loaded.delete(argv.at(-1)!.split('/').at(-1)!)
      return { exitCode: 0, stdout: '', stderr: '' }
    },
    systemdUserManagerAvailable: () => true,
    platformArgv: [`/bin/${PLATFORM_SLUG}`],
    declaredSubdomains: () => ({ subdomains: [], warnings: [] }),
  }
  return { root, stateRoot, systemdDirectory, launchdDirectory, commands, loaded, deps }
}

test('systemd install is idempotent, keeps the key, and reports the browser hint', async () => {
  const f = await fixture('linux')
  try {
    const first = await applySshTunnels([box], f.deps)
    const key = join(f.stateRoot, 'ssh-tunnels', 'id_ed25519')
    expect(first.changed).toBe(true)
    expect(first.message).toContain('Firefox also requires network.proxy.socks_remote_dns=true')
    expect(
      readFileSync(join(f.systemdDirectory, `${PLATFORM_SLUG}-tunnel-box.service`), 'utf8'),
    ).toContain('RestartSec=30')
    const pacUnit = readFileSync(join(f.systemdDirectory, TUNNEL_PAC_SYSTEMD_UNIT), 'utf8')
    expect(pacUnit).toContain(`Environment="PATH=${systemdServicePath(f.deps.home)}"`)
    expect(pacUnit).toContain(`Environment="${STATE_HOME_ENV}=${f.stateRoot}"`)
    expect(readFileSync(join(f.stateRoot, 'proxy.pac'), 'utf8')).toContain('SOCKS5 127.0.0.1:1081')
    writeFileSync(key, 'preserve-me')
    f.commands.length = 0

    const second = await applySshTunnels([box], f.deps)
    expect(second.changed).toBe(false)
    expect(readFileSync(key, 'utf8')).toBe('preserve-me')
    expect(f.commands).toEqual([])
  } finally {
    await rm(f.root, { recursive: true, force: true })
  }
})

test('applies declared subdomains to the PAC and preserves recipe warnings', async () => {
  const f = await fixture('linux')
  try {
    const result = await applySshTunnels([box], {
      ...f.deps,
      declaredSubdomains: () => ({
        subdomains: ['admin', 'app'],
        warnings: [
          `Tunnel subdomains skipped for project broken at /projects/broken/${PLATFORM_SLUG}.jsonc`,
        ],
      }),
    })
    expect(result.message).toContain('project broken')
    expect(readFileSync(join(f.stateRoot, 'proxy.pac'), 'utf8')).toContain(
      'shExpMatch(host, "*.box")',
    )
  } finally {
    await rm(f.root, { recursive: true, force: true })
  }
})

test('dropping one systemd host removes only its unit and rewrites the PAC', async () => {
  const f = await fixture('linux')
  try {
    await applySshTunnels([box, laptop], f.deps)
    writeFileSync(join(f.systemdDirectory, 'unrelated.service'), 'keep')
    f.commands.length = 0
    const result = await applySshTunnels([box], f.deps)

    expect(result.changed).toBe(true)
    expect(existsSync(join(f.systemdDirectory, `${PLATFORM_SLUG}-tunnel-laptop.service`))).toBe(
      false,
    )
    expect(existsSync(join(f.systemdDirectory, `${PLATFORM_SLUG}-tunnel-box.service`))).toBe(true)
    expect(readFileSync(join(f.systemdDirectory, 'unrelated.service'), 'utf8')).toBe('keep')
    expect(existsSync(join(f.stateRoot, 'ssh-tunnels', 'id_ed25519'))).toBe(true)
    expect(readFileSync(join(f.stateRoot, 'proxy.pac'), 'utf8')).not.toContain('laptop')
    expect(f.commands).toContainEqual([
      '/bin/systemctl',
      '--user',
      'disable',
      '--now',
      `${PLATFORM_SLUG}-tunnel-laptop.service`,
    ])
  } finally {
    await rm(f.root, { recursive: true, force: true })
  }
})

test('configured tunnels refuse missing OpenSSH with its install remedy', async () => {
  const f = await fixture('linux')
  try {
    await expect(
      applySshTunnels([box], {
        ...f.deps,
        which: (name) => (name === 'ssh' ? null : `/bin/${name}`),
      }),
    ).rejects.toThrow('sudo apt install openssh-client')
  } finally {
    await rm(f.root, { recursive: true, force: true })
  }
})

test('unset tunnels remove managed systemd state and produce no message', async () => {
  const f = await fixture('linux')
  try {
    await applySshTunnels([box], f.deps)
    const result = await applySshTunnels([], f.deps)
    expect(result.message).toBeNull()
    expect(existsSync(join(f.stateRoot, 'ssh-tunnels'))).toBe(false)
    expect(existsSync(join(f.stateRoot, 'proxy.pac'))).toBe(false)
    expect(existsSync(join(f.systemdDirectory, `${PLATFORM_SLUG}-tunnel-box.service`))).toBe(false)
  } finally {
    await rm(f.root, { recursive: true, force: true })
  }
})

test('launchd install is unchanged when the exact agent remains loaded', async () => {
  const f = await fixture('darwin')
  try {
    const first = await applySshTunnels([box], f.deps)
    expect(first.changed).toBe(true)
    const target = join(f.launchdDirectory, 'com.user.tunnel.box.plist')
    expect(readFileSync(target, 'utf8')).toContain('<key>KeepAlive</key>')
    f.commands.length = 0
    const second = await applySshTunnels([box], f.deps)
    expect(second.changed).toBe(false)
    expect(f.commands).toEqual([['/bin/networksetup', '-listallnetworkservices']])
  } finally {
    await rm(f.root, { recursive: true, force: true })
  }
})

test('gathers declared tunnels and only exact managed residue', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ssh-tunnel-plan-'))
  const configRoot = join(root, 'config')
  const stateRoot = join(root, 'state')
  const systemdDirectory = join(root, 'xdg', 'systemd', 'user')
  const launchdDirectory = join(root, 'Library', 'LaunchAgents')
  const environment = {
    HOME: root,
    XDG_CONFIG_HOME: join(root, 'xdg'),
    [CONFIG_HOME_ENV]: configRoot,
    [STATE_HOME_ENV]: stateRoot,
  }
  try {
    expect(gatherSshTunnelPlanFact(environment, 'linux')).toEqual({
      tunnels: [],
      residue: false,
    })

    await mkdir(configRoot, { recursive: true })
    writeFileSync(join(configRoot, 'machine.toml'), '[machine]\ntunnels = "box:1081"\n')
    expect(gatherSshTunnelPlanFact(environment, 'linux')).toEqual({
      tunnels: [box],
      residue: false,
    })

    await mkdir(stateRoot, { recursive: true })
    writeFileSync(join(stateRoot, 'proxy.pac'), 'managed')
    expect(gatherSshTunnelPlanFact(environment, 'linux').residue).toBe(true)
    await rm(join(stateRoot, 'proxy.pac'))

    const keyDirectory = join(stateRoot, 'ssh-tunnels')
    await mkdir(keyDirectory, { recursive: true })
    writeFileSync(join(keyDirectory, 'id_ed25519'), 'managed')
    expect(gatherSshTunnelPlanFact(environment, 'linux').residue).toBe(true)
    await rm(keyDirectory, { recursive: true })

    await mkdir(systemdDirectory, { recursive: true })
    writeFileSync(join(systemdDirectory, `${PLATFORM_SLUG}-tunnel-box.service`), 'managed')
    expect(gatherSshTunnelPlanFact(environment, 'linux').residue).toBe(true)
    await rm(join(systemdDirectory, `${PLATFORM_SLUG}-tunnel-box.service`))
    writeFileSync(join(systemdDirectory, `${PLATFORM_SLUG}-tunnel-box.service.bak`), 'stray')
    expect(gatherSshTunnelPlanFact(environment, 'linux').residue).toBe(false)
    writeFileSync(join(systemdDirectory, TUNNEL_PAC_SYSTEMD_UNIT), 'managed PAC')
    expect(gatherSshTunnelPlanFact(environment, 'linux').residue).toBe(true)
    await rm(join(systemdDirectory, TUNNEL_PAC_SYSTEMD_UNIT))

    await mkdir(launchdDirectory, { recursive: true })
    writeFileSync(join(launchdDirectory, 'com.user.tunnel.box.plist'), 'managed')
    expect(gatherSshTunnelPlanFact(environment, 'darwin').residue).toBe(true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('dropping one launchd host unloads and removes only its agent and rewrites the PAC', async () => {
  const f = await fixture('darwin')
  try {
    await applySshTunnels([box, laptop], f.deps)
    writeFileSync(join(f.launchdDirectory, 'unrelated.plist'), 'keep')
    f.commands.length = 0

    const result = await applySshTunnels([box], f.deps)

    expect(result.changed).toBe(true)
    expect(existsSync(join(f.launchdDirectory, 'com.user.tunnel.laptop.plist'))).toBe(false)
    expect(existsSync(join(f.launchdDirectory, 'com.user.tunnel.box.plist'))).toBe(true)
    expect(readFileSync(join(f.launchdDirectory, 'unrelated.plist'), 'utf8')).toBe('keep')
    expect(readFileSync(join(f.stateRoot, 'proxy.pac'), 'utf8')).not.toContain('laptop')
    expect(f.commands).toContainEqual([
      '/bin/launchctl',
      'bootout',
      'gui/501/com.user.tunnel.laptop',
    ])
  } finally {
    await rm(f.root, { recursive: true, force: true })
  }
})

test('a changed declaration rewrites the unit and restarts the loaded tunnel', async () => {
  const f = await fixture('linux')
  try {
    await applySshTunnels([box], f.deps)
    f.commands.length = 0
    const moved = await applySshTunnels([{ ...box, localPort: 1091 }], f.deps)
    const unit = join(f.systemdDirectory, `${PLATFORM_SLUG}-tunnel-box.service`)
    expect(moved.changed).toBe(true)
    expect(readFileSync(unit, 'utf8')).toContain('1091')
    expect(f.commands).toContainEqual([
      '/bin/systemctl',
      '--user',
      'restart',
      `${PLATFORM_SLUG}-tunnel-box.service`,
    ])
  } finally {
    await rm(f.root, { recursive: true, force: true })
  }
})

const ownHost = {
  status: 'accepted',
  id: '10000000-0000-4000-8000-000000000001',
  spaceId: '',
  machineId: '10000000-0000-4000-8000-000000000010',
  name: 'desktop',
  addresses: [{ network: 'mesh', host: '192.0.2.1', port: 22 }],
  logins: [
    { kind: PLATFORM_SLUG, user: 'dev', allowedMachineIds: 'all', default: true, approval: 'none' },
  ],
  sshPublicKey: 'ssh-ed25519 AAAA',
  hostKey: 'ssh-ed25519 BBBB',
  tunnelPublicKeys: [],
  wakeProvider: null,
  signer: '',
  signedAt: 1,
  signature: '',
} satisfies ListedSshHost
const boxHost = {
  ...ownHost,
  name: 'box',
  id: '10000000-0000-4000-8000-000000000002',
  machineId: '10000000-0000-4000-8000-000000000020',
  addresses: [{ network: 'mesh', host: '192.0.2.20', port: 2222 }],
}

const laptopHost = {
  ...boxHost,
  name: 'laptop',
  id: '10000000-0000-4000-8000-000000000003',
  machineId: '10000000-0000-4000-8000-000000000030',
  addresses: [{ network: 'mesh', host: '192.0.2.30', port: 22 }],
}

test('refresh follows a signed rename without restarting a unit or changing the automatic proxy', async () => {
  const f = await fixture('darwin')
  const declarations = parseTunnels('box:1081,box:8010=127.0.0.1:8000')
  const env = { HOME: f.deps.home, [STATE_HOME_ENV]: f.stateRoot }
  const scope = {
    kind: 'refresh' as const,
    entries: [ownHost, boxHost],
    machineId: ownHost.machineId,
    env,
  }
  try {
    await applySshTunnels(declarations, f.deps, scope)
    expect(f.commands.some((argv) => argv[0]?.endsWith('/networksetup'))).toBeFalse()
    f.commands.length = 0
    const renamedScope = { ...scope, entries: [ownHost, { ...boxHost, name: 'laptop' }] }
    await expect(applySshTunnels(declarations, f.deps, renamedScope)).resolves.toMatchObject({
      changed: true,
    })
    const pac = readFileSync(join(f.stateRoot, 'proxy.pac'), 'utf8')
    expect(pac).toContain('"laptop"')
    expect(pac).not.toContain('"box"')
    expect(f.commands).toEqual([])
    await expect(applySshTunnels(declarations, f.deps, renamedScope)).resolves.toMatchObject({
      changed: false,
    })
    expect(f.commands).toEqual([])
    await applySshTunnels([], f.deps, renamedScope)
    expect(existsSync(join(f.stateRoot, 'ssh-tunnels', 'id_ed25519'))).toBeFalse()
  } finally {
    await rm(f.root, { recursive: true, force: true })
  }
})

async function refreshFixture() {
  const f = await fixture('linux')
  const env = { HOME: f.deps.home, [STATE_HOME_ENV]: f.stateRoot }
  const scope = {
    kind: 'refresh' as const,
    entries: [ownHost, boxHost],
    machineId: ownHost.machineId,
    env,
  }
  return {
    ...f,
    scope,
    unit: join(f.systemdDirectory, `${PLATFORM_SLUG}-tunnel-box.service`),
    sharedKey: join(f.stateRoot, 'ssh-tunnels', 'id_ed25519'),
  }
}

test('setup removes an undeclared unmarked unit before starting the desired unit', async () => {
  const f = await refreshFixture()
  const obsolete = join(f.systemdDirectory, `${PLATFORM_SLUG}-tunnel-laptop.service`)
  try {
    await mkdir(f.systemdDirectory)
    writeFileSync(obsolete, 'unmarked')
    await applySshTunnels([box], f.deps)

    expect(existsSync(obsolete)).toBeFalse()
    expect(readFileSync(f.unit, 'utf8')).toContain(`entry=${boxHost.id}`)
    const stop = f.commands.findIndex((argv) => argv.includes('disable'))
    const start = f.commands.findIndex((argv) => argv.includes('enable'))
    expect(stop).toBeGreaterThanOrEqual(0)
    expect(start).toBeGreaterThan(stop)
  } finally {
    await rm(f.root, { recursive: true, force: true })
  }
})

test('refresh leaves an undeclared unmarked unit alone while removing a marked unit', async () => {
  const f = await refreshFixture()
  const unmarked = join(f.systemdDirectory, `${PLATFORM_SLUG}-tunnel-laptop.service`)
  try {
    await applySshTunnels([box], f.deps, f.scope)
    writeFileSync(unmarked, 'unmarked')
    f.commands.length = 0
    await applySshTunnels([], f.deps, f.scope)

    expect(existsSync(f.unit)).toBeFalse()
    expect(readFileSync(unmarked, 'utf8')).toBe('unmarked')
    expect(f.commands.flat()).not.toContain(`${PLATFORM_SLUG}-tunnel-laptop.service`)
  } finally {
    await rm(f.root, { recursive: true, force: true })
  }
})

test('refresh refuses to overwrite a declared unmarked unit and setup rewrites it in place', async () => {
  const f = await refreshFixture()
  const unitName = `${PLATFORM_SLUG}-tunnel-box.service`
  try {
    await mkdir(f.systemdDirectory)
    writeFileSync(f.unit, 'unmarked')
    f.loaded.add(unitName)
    await expect(applySshTunnels([box], f.deps, f.scope)).rejects.toThrow(
      `conflicts with unmarked unit ${unitName}; run \`${PLATFORM_SLUG} machine setup apply --yes\``,
    )
    expect(readFileSync(f.unit, 'utf8')).toBe('unmarked')
    expect(f.commands).toEqual([])

    await applySshTunnels([box], f.deps)
    expect(readFileSync(f.unit, 'utf8')).toContain(`entry=${boxHost.id}`)
    expect(f.commands).toContainEqual(['/bin/systemctl', '--user', 'restart', unitName])
    expect(f.commands.some((argv) => argv.includes('disable'))).toBeFalse()
  } finally {
    await rm(f.root, { recursive: true, force: true })
  }
})

test('last-tunnel cleanup preserves a stray per-host key and plan ignores it', async () => {
  const f = await refreshFixture()
  const stray = join(f.stateRoot, 'ssh-tunnels', 'id_ed25519-x')
  try {
    await applySshTunnels([box], f.deps)
    writeFileSync(stray, 'keep')
    await applySshTunnels([], f.deps)

    expect(existsSync(f.sharedKey)).toBeFalse()
    expect(readFileSync(stray, 'utf8')).toBe('keep')
    const env = { ...f.scope.env, [CONFIG_HOME_ENV]: join(f.root, 'config') }
    expect(gatherSshTunnelPlanFact(env, 'linux')).toEqual({ tunnels: [], residue: false })
  } finally {
    await rm(f.root, { recursive: true, force: true })
  }
})

test.each(['daemon-reload', 'restart'])(
  'a failed %s is retried by the next refresh',
  async (failing) => {
    const f = await refreshFixture()
    const declarations = parseTunnels('box:1081')
    const run = f.deps.run
    try {
      await applySshTunnels(declarations, f.deps, f.scope)
      const moved = { ...boxHost, addresses: [{ network: 'mesh', host: '192.0.2.21', port: 22 }] }
      const scope = { ...f.scope, entries: [ownHost, moved] }
      f.deps.run = (argv) =>
        argv.includes(failing) ? { exitCode: 1, stdout: '', stderr: 'no bus' } : run(argv)
      await expect(applySshTunnels(declarations, f.deps, scope)).rejects.toThrow('no bus')
      expect(readFileSync(f.unit, 'utf8')).toContain('192.0.2.20')
      f.deps.run = run
      f.commands.length = 0
      await applySshTunnels(declarations, f.deps, scope)
      expect(readFileSync(f.unit, 'utf8')).toContain('192.0.2.21')
      expect(f.commands.some((argv) => argv.includes('restart'))).toBeTrue()
    } finally {
      await rm(f.root, { recursive: true, force: true })
    }
  },
)

test('an interrupted cleanup of the last tunnel is finished by the next refresh', async () => {
  const f = await refreshFixture()
  const pac = join(f.stateRoot, 'proxy.pac')
  try {
    await applySshTunnels(parseTunnels('box:1081'), f.deps, f.scope)
    await rm(pac)
    mkdirSync(pac)
    await expect(applySshTunnels([], f.deps, f.scope)).rejects.toThrow()
    expect(existsSync(f.unit)).toBeFalse()
    expect(existsSync(f.sharedKey)).toBeTrue()
    await rm(pac, { recursive: true })
    writeFileSync(pac, 'stale')
    await applySshTunnels([], f.deps, f.scope)
    expect(existsSync(pac)).toBeFalse()
    expect(existsSync(f.sharedKey)).toBeFalse()
  } finally {
    await rm(f.root, { recursive: true, force: true })
  }
})

test.each(['signer-revoked', 'absent'])(
  'refresh stops a tunnel when its host is %s',
  async (reason) => {
    const f = await refreshFixture()
    const declarations = parseTunnels('box:1081')
    try {
      await applySshTunnels(declarations, f.deps, f.scope)
      const entries: ListedSshHost[] = [ownHost]
      if (reason !== 'absent') entries.push({ ...boxHost, status: 'refused', reason })
      await expect(
        applySshTunnels(declarations, f.deps, { ...f.scope, entries }),
      ).resolves.toMatchObject({
        changed: true,
        message: expect.stringContaining('box:1081 stopped'),
      })
      expect(existsSync(f.unit)).toBeFalse()
      const repeated = await applySshTunnels(declarations, f.deps, { ...f.scope, entries })
      expect(repeated.message).toBeNull()
      await applySshTunnels(declarations, f.deps, f.scope)
      expect(existsSync(f.unit)).toBeTrue()
    } finally {
      await rm(f.root, { recursive: true, force: true })
    }
  },
)
