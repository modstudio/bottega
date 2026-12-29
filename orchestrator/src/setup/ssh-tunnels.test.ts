import { expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs'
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
import { parseTunnels, type SshTunnel, TUNNEL_PAC_SYSTEMD_UNIT } from './ssh-tunnels-policy.ts'

const gx10: SshTunnel = { alias: 'gx10-stopal', name: 'gx10', socksPort: 1081 }
const hetzner: SshTunnel = { alias: 'hetzner-dev', name: 'hetzner', socksPort: 1082 }
const renamedGx10: SshTunnel = { alias: gx10.alias, name: 'hetzner', socksPort: 1082 }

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
    running: (_kind, identity) => loaded.has(identity),
    forwarding: async () => true,
    registeredMachineNames: async () => ({ kind: 'read', names: ['gx10', 'hetzner'] }),
    ownShortName: () => null,
    listHosts: async () => [ownHost, boxHost],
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
      if (argv[0] === '/bin/ssh-keygen') {
        const path = argv[argv.indexOf('-f') + 1]!
        writeFileSync(path, `private-${path}`)
        chmodSync(path, 0o644)
        writeFileSync(`${path}.pub`, `ssh-ed25519 AAAA-${path}\n`)
      }
      if (argv[0] === '/bin/ssh' && argv[1] === '-G') {
        return {
          exitCode: 0,
          stdout: `user dev\nhostname ${argv[2]}.example\nport 2222\n`,
          stderr: '',
        }
      }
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

test('systemd install is idempotent, keeps the key, and reports remote setup text', async () => {
  const f = await fixture('linux')
  try {
    const first = await applySshTunnels([gx10], f.deps)
    const key = join(f.stateRoot, 'ssh-tunnels', 'id_ed25519-gx10')
    expect(first.changed).toBe(true)
    expect(first.message).toContain(
      'restrict,port-forwarding,command="/bin/false",permitopen="gx10:*" ssh-ed25519',
    )
    expect(first.message).toContain('gx10 remote /etc/hosts: 127.0.0.1 gx10')
    expect(statSync(key).mode & 0o777).toBe(0o600)
    expect(
      readFileSync(join(f.systemdDirectory, `${PLATFORM_SLUG}-tunnel-gx10.service`), 'utf8'),
    ).toContain('RestartSec=30')
    const pacUnit = readFileSync(join(f.systemdDirectory, TUNNEL_PAC_SYSTEMD_UNIT), 'utf8')
    expect(pacUnit).toContain(`Environment="PATH=${systemdServicePath(f.deps.home)}"`)
    expect(pacUnit).toContain(`Environment="${STATE_HOME_ENV}=${f.stateRoot}"`)
    expect(readFileSync(join(f.stateRoot, 'proxy.pac'), 'utf8')).toContain('SOCKS5 127.0.0.1:1081')
    writeFileSync(key, 'preserve-me')
    f.commands.length = 0

    const second = await applySshTunnels([gx10], f.deps)
    expect(second.changed).toBe(false)
    expect(readFileSync(key, 'utf8')).toBe('preserve-me')
    expect(f.commands).toEqual([['/bin/ssh', '-G', 'gx10-stopal']])
  } finally {
    await rm(f.root, { recursive: true, force: true })
  }
})

test('applies declared subdomains to every tunnel output and preserves recipe warnings', async () => {
  const f = await fixture('linux')
  try {
    const result = await applySshTunnels([gx10], {
      ...f.deps,
      declaredSubdomains: () => ({
        subdomains: ['admin', 'app'],
        warnings: [
          `Tunnel subdomains skipped for project broken at /projects/broken/${PLATFORM_SLUG}.jsonc`,
        ],
      }),
    })
    expect(result.message).toContain(
      'permitopen="gx10:*",permitopen="admin.gx10:*",permitopen="app.gx10:*"',
    )
    expect(result.message).toContain('127.0.0.1 gx10 admin.gx10 app.gx10')
    expect(result.message).toContain('project broken')
    expect(readFileSync(join(f.stateRoot, 'proxy.pac'), 'utf8')).toContain(
      'shExpMatch(host, "*.gx10")',
    )
  } finally {
    await rm(f.root, { recursive: true, force: true })
  }
})

test('dropping one systemd host removes only its unit and key and rewrites the PAC', async () => {
  const f = await fixture('linux')
  try {
    await applySshTunnels([gx10, hetzner], f.deps)
    writeFileSync(join(f.systemdDirectory, 'unrelated.service'), 'keep')
    f.commands.length = 0
    const result = await applySshTunnels([gx10], f.deps)

    expect(result.changed).toBe(true)
    expect(existsSync(join(f.systemdDirectory, `${PLATFORM_SLUG}-tunnel-hetzner.service`))).toBe(
      false,
    )
    expect(existsSync(join(f.systemdDirectory, `${PLATFORM_SLUG}-tunnel-gx10.service`))).toBe(true)
    expect(readFileSync(join(f.systemdDirectory, 'unrelated.service'), 'utf8')).toBe('keep')
    expect(existsSync(join(f.stateRoot, 'ssh-tunnels', 'id_ed25519-hetzner'))).toBe(false)
    expect(readFileSync(join(f.stateRoot, 'proxy.pac'), 'utf8')).not.toContain('hetzner')
    expect(f.commands).toContainEqual([
      '/bin/systemctl',
      '--user',
      'disable',
      '--now',
      `${PLATFORM_SLUG}-tunnel-hetzner.service`,
    ])
  } finally {
    await rm(f.root, { recursive: true, force: true })
  }
})

test('configured tunnels refuse missing OpenSSH with its install remedy', async () => {
  const f = await fixture('linux')
  try {
    await expect(
      applySshTunnels([gx10], {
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
    await applySshTunnels([gx10], f.deps)
    const result = await applySshTunnels([], f.deps)
    expect(result.message).toBeNull()
    expect(existsSync(join(f.stateRoot, 'ssh-tunnels'))).toBe(false)
    expect(existsSync(join(f.stateRoot, 'proxy.pac'))).toBe(false)
    expect(existsSync(join(f.systemdDirectory, `${PLATFORM_SLUG}-tunnel-gx10.service`))).toBe(false)
  } finally {
    await rm(f.root, { recursive: true, force: true })
  }
})

test('launchd install is unchanged when the exact agent remains loaded', async () => {
  const f = await fixture('darwin')
  try {
    const first = await applySshTunnels([gx10], f.deps)
    expect(first.changed).toBe(true)
    const target = join(f.launchdDirectory, 'com.user.tunnel.gx10.plist')
    expect(readFileSync(target, 'utf8')).toContain('<key>KeepAlive</key>')
    f.commands.length = 0
    const second = await applySshTunnels([gx10], f.deps)
    expect(second.changed).toBe(false)
    expect(f.commands).toEqual([
      ['/bin/ssh', '-G', 'gx10-stopal'],
      ['/bin/networksetup', '-listallnetworkservices'],
    ])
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
      names: { kind: 'unreadable', message: 'machine rows were not supplied by setup planning' },
    })

    await mkdir(configRoot, { recursive: true })
    writeFileSync(
      join(configRoot, 'machine.toml'),
      '[machine]\ntunnels = "gx10-stopal=gx10:1081"\n',
    )
    expect(gatherSshTunnelPlanFact(environment, 'linux')).toEqual({
      tunnels: [gx10],
      residue: false,
      names: { kind: 'unreadable', message: 'machine rows were not supplied by setup planning' },
    })

    await mkdir(stateRoot, { recursive: true })
    writeFileSync(join(stateRoot, 'proxy.pac'), 'managed')
    expect(gatherSshTunnelPlanFact(environment, 'linux').residue).toBe(true)
    await rm(join(stateRoot, 'proxy.pac'))

    const keyDirectory = join(stateRoot, 'ssh-tunnels')
    await mkdir(keyDirectory, { recursive: true })
    writeFileSync(join(keyDirectory, 'id_ed25519-gx10'), 'managed')
    expect(gatherSshTunnelPlanFact(environment, 'linux').residue).toBe(true)
    await rm(keyDirectory, { recursive: true })

    await mkdir(systemdDirectory, { recursive: true })
    writeFileSync(join(systemdDirectory, `${PLATFORM_SLUG}-tunnel-gx10.service`), 'managed')
    expect(gatherSshTunnelPlanFact(environment, 'linux').residue).toBe(true)
    await rm(join(systemdDirectory, `${PLATFORM_SLUG}-tunnel-gx10.service`))
    writeFileSync(join(systemdDirectory, `${PLATFORM_SLUG}-tunnel-gx10.service.bak`), 'stray')
    expect(gatherSshTunnelPlanFact(environment, 'linux').residue).toBe(false)
    writeFileSync(join(systemdDirectory, TUNNEL_PAC_SYSTEMD_UNIT), 'managed PAC')
    expect(gatherSshTunnelPlanFact(environment, 'linux').residue).toBe(true)
    await rm(join(systemdDirectory, TUNNEL_PAC_SYSTEMD_UNIT))

    await mkdir(launchdDirectory, { recursive: true })
    writeFileSync(join(launchdDirectory, 'com.user.tunnel.gx10.plist'), 'managed')
    expect(gatherSshTunnelPlanFact(environment, 'darwin').residue).toBe(true)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('dropping one launchd host unloads and removes only its agent and rewrites the PAC', async () => {
  const f = await fixture('darwin')
  try {
    await applySshTunnels([gx10, hetzner], f.deps)
    writeFileSync(join(f.launchdDirectory, 'unrelated.plist'), 'keep')
    f.commands.length = 0

    const result = await applySshTunnels([gx10], f.deps)

    expect(result.changed).toBe(true)
    expect(existsSync(join(f.launchdDirectory, 'com.user.tunnel.hetzner.plist'))).toBe(false)
    expect(existsSync(join(f.launchdDirectory, 'com.user.tunnel.gx10.plist'))).toBe(true)
    expect(readFileSync(join(f.launchdDirectory, 'unrelated.plist'), 'utf8')).toBe('keep')
    expect(readFileSync(join(f.stateRoot, 'proxy.pac'), 'utf8')).not.toContain('hetzner')
    expect(f.commands).toContainEqual([
      '/bin/launchctl',
      'bootout',
      'gui/501/com.user.tunnel.hetzner',
    ])
  } finally {
    await rm(f.root, { recursive: true, force: true })
  }
})

test('a changed declaration rewrites the unit and restarts the loaded tunnel', async () => {
  const f = await fixture('linux')
  try {
    await applySshTunnels([gx10], f.deps)
    f.commands.length = 0
    const moved = await applySshTunnels([{ ...gx10, socksPort: 1091 }], f.deps)
    const unit = join(f.systemdDirectory, `${PLATFORM_SLUG}-tunnel-gx10.service`)
    expect(moved.changed).toBe(true)
    expect(readFileSync(unit, 'utf8')).toContain('1091')
    expect(f.commands).toContainEqual([
      '/bin/systemctl',
      '--user',
      'restart',
      `${PLATFORM_SLUG}-tunnel-gx10.service`,
    ])
  } finally {
    await rm(f.root, { recursive: true, force: true })
  }
})

test('a rename keeps the old key and supervisor until the replacement forwards', async () => {
  const f = await fixture('linux')
  try {
    await applySshTunnels([gx10], f.deps)
    let replacementRunning = false
    f.deps.running = (_kind, identity) =>
      identity === `${PLATFORM_SLUG}-tunnel-gx10.service` || replacementRunning
    f.deps.forwarding = async (port) => port === gx10.socksPort || port === renamedGx10.socksPort

    await applySshTunnels([renamedGx10], f.deps)
    const oldKey = join(f.stateRoot, 'ssh-tunnels', 'id_ed25519-gx10')
    const oldUnit = join(f.systemdDirectory, `${PLATFORM_SLUG}-tunnel-gx10.service`)
    expect(existsSync(oldKey)).toBeTrue()
    expect(existsSync(oldUnit)).toBeTrue()
    expect(existsSync(join(f.stateRoot, 'ssh-tunnels', 'id_ed25519-hetzner'))).toBeTrue()

    await applySshTunnels([renamedGx10], f.deps)
    expect(existsSync(oldKey)).toBeTrue()
    expect(existsSync(oldUnit)).toBeTrue()

    replacementRunning = true
    await applySshTunnels([renamedGx10], f.deps)
    expect(existsSync(oldKey)).toBeFalse()
    expect(existsSync(oldUnit)).toBeFalse()
  } finally {
    await rm(f.root, { recursive: true, force: true })
  }
})

test('a rename that reuses the installed SOCKS port refuses without changing artifacts', async () => {
  const f = await fixture('linux')
  try {
    await applySshTunnels([gx10], f.deps)
    const key = join(f.stateRoot, 'ssh-tunnels', 'id_ed25519-gx10')
    const unit = join(f.systemdDirectory, `${PLATFORM_SLUG}-tunnel-gx10.service`)
    const pac = join(f.stateRoot, 'proxy.pac')
    const before = [readFileSync(key), readFileSync(unit), readFileSync(pac)]
    f.commands.length = 0

    await expect(
      applySshTunnels([{ ...renamedGx10, socksPort: gx10.socksPort }], f.deps),
    ).rejects.toThrow('give hetzner a free SOCKS port in machine.tunnels')
    expect([readFileSync(key), readFileSync(unit), readFileSync(pac)]).toEqual(before)
    expect(f.commands).toEqual([])
  } finally {
    await rm(f.root, { recursive: true, force: true })
  }
})

test('an unreadable machine-name record preserves all existing tunnel artifacts', async () => {
  const f = await fixture('linux')
  try {
    await applySshTunnels([gx10], f.deps)
    const key = join(f.stateRoot, 'ssh-tunnels', 'id_ed25519-gx10')
    const unit = join(f.systemdDirectory, `${PLATFORM_SLUG}-tunnel-gx10.service`)
    const pac = join(f.stateRoot, 'proxy.pac')
    const before = [readFileSync(key), readFileSync(unit), readFileSync(pac)]
    f.commands.length = 0
    f.deps.registeredMachineNames = async () => {
      throw new Error('offline')
    }

    await expect(applySshTunnels([gx10], f.deps)).rejects.toThrow('record doctor')
    expect([readFileSync(key), readFileSync(unit), readFileSync(pac)]).toEqual(before)
    expect(f.commands).toEqual([])
  } finally {
    await rm(f.root, { recursive: true, force: true })
  }
})

test('an unregistered tunnel name refuses before creating artifacts', async () => {
  const f = await fixture('linux')
  try {
    await expect(
      applySshTunnels([{ alias: 'missing', name: 'missing', socksPort: 1083 }], f.deps),
    ).rejects.toThrow('machine.tunnels names unregistered machine missing')
    expect(existsSync(join(f.stateRoot, 'ssh-tunnels'))).toBeFalse()
  } finally {
    await rm(f.root, { recursive: true, force: true })
  }
})

test('this machine short name enters validation through the dependency seam', async () => {
  const f = await fixture('linux')
  try {
    f.deps.registeredMachineNames = async () => ({ kind: 'read', names: [] })
    f.deps.ownShortName = () => 'gx10'
    await expect(applySshTunnels([gx10], f.deps)).resolves.toMatchObject({ changed: true })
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

test('refresh preserves a conflicting legacy unit and setup migrates it before starting the new unit', async () => {
  const f = await fixture('linux')
  const declarations = parseTunnels('box:1081')
  const legacy = { alias: 'old', name: 'box', socksPort: 1081 }
  f.deps.ownShortName = () => 'box'
  const unit = join(f.systemdDirectory, `${PLATFORM_SLUG}-tunnel-box.service`)
  const oldKey = join(f.stateRoot, 'ssh-tunnels', 'id_ed25519-box')
  const env = { HOME: f.deps.home, [STATE_HOME_ENV]: f.stateRoot }
  const scope = {
    kind: 'refresh' as const,
    entries: [ownHost, boxHost],
    machineId: ownHost.machineId,
    env,
  }
  try {
    await applySshTunnels([legacy], f.deps)
    const before = readFileSync(unit)
    f.commands.length = 0
    await expect(applySshTunnels(declarations, f.deps, scope)).rejects.toThrow(
      `box:1081 conflicts with installed legacy unit ${PLATFORM_SLUG}-tunnel-box.service; run \`${PLATFORM_SLUG} machine setup apply --yes\``,
    )
    expect(readFileSync(unit)).toEqual(before)
    expect(existsSync(oldKey)).toBeTrue()
    expect(f.commands).toEqual([])
    await applySshTunnels(declarations, f.deps)
    const stop = f.commands.findIndex((argv) => argv.includes('disable'))
    const start = f.commands.findIndex((argv) => argv.includes('enable'))
    expect(stop).toBeGreaterThanOrEqual(0)
    expect(start).toBeGreaterThan(stop)
    expect(readFileSync(unit, 'utf8')).toContain(`entry=${boxHost.id}`)
    expect(existsSync(oldKey)).toBeFalse()
    const namedKey = join(f.stateRoot, 'ssh-tunnels', 'id_ed25519')
    expect(readFileSync(namedKey, 'utf8')).toBe('test fixture')
    expect(existsSync(`${namedKey}.pub`)).toBeTrue()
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
    namedKey: join(f.stateRoot, 'ssh-tunnels', 'id_ed25519'),
  }
}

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

test('an interrupted cleanup of the last named tunnel is finished by the next refresh', async () => {
  const f = await refreshFixture()
  const pac = join(f.stateRoot, 'proxy.pac')
  try {
    await applySshTunnels(parseTunnels('box:1081'), f.deps, f.scope)
    await rm(pac)
    mkdirSync(pac)
    await expect(applySshTunnels([], f.deps, f.scope)).rejects.toThrow()
    expect(existsSync(f.unit)).toBeFalse()
    expect(existsSync(f.namedKey)).toBeTrue()
    await rm(pac, { recursive: true })
    writeFileSync(pac, 'stale')
    await applySshTunnels([], f.deps, f.scope)
    expect(existsSync(pac)).toBeFalse()
    expect(existsSync(f.namedKey)).toBeFalse()
  } finally {
    await rm(f.root, { recursive: true, force: true })
  }
})

test('refresh stops a named tunnel redeclared in the old form and leaves the rest to setup', async () => {
  const f = await refreshFixture()
  try {
    await applySshTunnels(parseTunnels('box:1081'), f.deps, f.scope)
    await applySshTunnels(parseTunnels('old=box:1082'), f.deps, f.scope)
    expect(existsSync(f.unit)).toBeFalse()
    expect(existsSync(f.namedKey)).toBeFalse()
    expect(f.loaded.has(`${PLATFORM_SLUG}-tunnel-box.service`)).toBeFalse()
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
