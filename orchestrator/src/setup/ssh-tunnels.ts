// concern: setup declared SSH tunnels
/** Reconciles dynamic per-host tunnel state without writing to any remote host. */

import { existsSync, lstatSync, readdirSync } from 'node:fs'
import { chmod, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { startBoundedSync } from '../../../shared/bounded-process.ts'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { readMachineValue, storedMachineNames } from '../../../shared/machine-config.ts'
import { bottegaEntryArgv } from '../../../shared/self-spawn.ts'
import { resolveStateRoot } from '../../../shared/state-directory.ts'
import { managedSshFiles } from '../ssh/ssh-file-layout.ts'
import {
  requireSystemdUserManager,
  systemdUserManagerAvailable,
} from './setup-systemd-schedules.ts'
import { pacAgentPresent, reconcileAutomaticProxy, reconcilePacAgent } from './ssh-tunnel-pac.ts'
import { type DeclaredTunnelSubdomains, declaredTunnelSubdomains } from './ssh-tunnel-subdomains.ts'
import {
  decideTunnelArtifactReconciliation,
  type InstalledTunnelArtifact,
  isLegacyTunnel,
  parseTunnels,
  type RegisteredMachineNames,
  type ResolvedSshTunnel,
  renderTunnelLaunchdPlist,
  renderTunnelProxyPac,
  renderTunnelSystemdUnit,
  reusedRenamePortRefusal,
  SSH_TUNNEL_LAUNCHD_PREFIX,
  SSH_TUNNEL_SYSTEMD_PREFIX,
  type SshTunnel,
  TUNNEL_PAC_NAME,
  TUNNEL_PAC_SYSTEMD_UNIT,
  TUNNEL_PAC_URL,
  tunnelAuthorizedKeysLine,
  tunnelLaunchdLabel,
  tunnelRemoteHostsLine,
  tunnelSystemdUnitName,
  validateTunnelMachineNames,
} from './ssh-tunnels-policy.ts'

const KEY_PREFIX = 'id_ed25519-'

export type SshTunnelPlanFact = {
  tunnels: SshTunnel[]
  residue: boolean
  names: RegisteredMachineNames
}
export type SshTunnelApplyResult = { changed: boolean; message: string | null }
type CommandResult = { exitCode: number; stdout: string; stderr: string }

export type SshTunnelApplyDependencies = {
  platform: NodeJS.Platform
  home: string
  stateRoot: string
  systemdDirectory: string
  launchdDirectory: string
  uid: number | undefined
  which(name: string): string | null
  run(argv: string[]): CommandResult
  systemdUserManagerAvailable(): boolean
  loaded(kind: 'systemd' | 'launchd', identity: string): boolean
  running(kind: 'systemd' | 'launchd', identity: string): boolean
  forwarding(socksPort: number): Promise<boolean>
  registeredMachineNames(): Promise<RegisteredMachineNames>
  ownShortName(): string | null
  platformArgv: string[]
  declaredSubdomains(): DeclaredTunnelSubdomains
}

function tunnelStateDirectory(stateRoot: string): string {
  return join(stateRoot, 'ssh-tunnels')
}

function proxyPacPath(stateRoot: string): string {
  return join(stateRoot, TUNNEL_PAC_NAME)
}

function isManagedName(name: string, prefix: string, suffix: string): boolean {
  return name.startsWith(prefix) && name.endsWith(suffix)
}

function hasManagedNames(
  directory: string,
  prefix: string,
  suffix: string,
  excluded: (name: string) => boolean = () => false,
): boolean {
  try {
    return readdirSync(directory).some(
      (name) => isManagedName(name, prefix, suffix) && !excluded(name),
    )
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

function isTunnelSystemdUnit(name: string): boolean {
  return name !== TUNNEL_PAC_SYSTEMD_UNIT
}

function supervisorDirectories(environment: Record<string, string | undefined>): {
  home: string
  systemdDirectory: string
  launchdDirectory: string
} {
  const home = environment.HOME ?? homedir()
  return {
    home,
    systemdDirectory: join(environment.XDG_CONFIG_HOME ?? join(home, '.config'), 'systemd', 'user'),
    launchdDirectory: join(home, 'Library', 'LaunchAgents'),
  }
}

export function gatherSshTunnelPlanFact(
  environment: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): SshTunnelPlanFact {
  const tunnels = parseTunnels(readMachineValue('machine.tunnels', environment)).filter(
    isLegacyTunnel,
  )
  const stateRoot = resolveStateRoot(environment)
  const { systemdDirectory, launchdDirectory } = supervisorDirectories(environment)
  const residue =
    existsSync(proxyPacPath(stateRoot)) ||
    hasManagedNames(tunnelStateDirectory(stateRoot), KEY_PREFIX, '') ||
    (platform === 'linux' &&
      hasManagedNames(
        systemdDirectory,
        SSH_TUNNEL_SYSTEMD_PREFIX,
        '.service',
        (name) => !isTunnelSystemdUnit(name),
      )) ||
    (platform === 'darwin' &&
      hasManagedNames(launchdDirectory, SSH_TUNNEL_LAUNCHD_PREFIX, '.plist')) ||
    pacAgentPresent(platform, systemdDirectory, launchdDirectory)
  return {
    tunnels,
    residue,
    names: { kind: 'unreadable', message: 'machine rows were not supplied by setup planning' },
  }
}

function defaultDependencies(): SshTunnelApplyDependencies {
  const stateRoot = resolveStateRoot(process.env)
  const { home, systemdDirectory, launchdDirectory } = supervisorDirectories(process.env)
  const run = (argv: string[]): CommandResult => startBoundedSync(argv, { budget: 'process-table' })
  return {
    platform: process.platform,
    home,
    stateRoot,
    systemdDirectory,
    launchdDirectory,
    uid: process.getuid?.(),
    which: (name) => Bun.which(name),
    run,
    systemdUserManagerAvailable,
    platformArgv: bottegaEntryArgv(PLATFORM_SLUG),
    declaredSubdomains: () => declaredTunnelSubdomains(),
    loaded: (kind, identity) => {
      if (kind === 'systemd') {
        const systemctl = Bun.which('systemctl')
        return Boolean(
          systemctl && run([systemctl, '--user', 'is-active', identity]).exitCode === 0,
        )
      }
      if (process.platform !== 'darwin') return false
      const controller = Bun.which('launchctl')
      const uid = process.getuid?.()
      return Boolean(
        controller &&
          uid !== undefined &&
          run([controller, 'print', `gui/${uid}/${identity}`]).exitCode === 0,
      )
    },
    running: (kind, identity) => {
      if (kind === 'systemd') {
        const systemctl = Bun.which('systemctl')
        if (!systemctl) return false
        const result = run([
          systemctl,
          '--user',
          'show',
          identity,
          '--property=ActiveState',
          '--property=SubState',
        ])
        return (
          result.exitCode === 0 &&
          /(?:^|\n)ActiveState=active(?:\n|$)/.test(result.stdout) &&
          /(?:^|\n)SubState=running(?:\n|$)/.test(result.stdout)
        )
      }
      if (process.platform !== 'darwin') return false
      const controller = Bun.which('launchctl')
      const uid = process.getuid?.()
      if (!controller || uid === undefined) return false
      const result = run([controller, 'print', `gui/${uid}/${identity}`])
      return result.exitCode === 0 && /(?:^|\n)\s*pid\s*=\s*\d+\s*(?:\n|$)/.test(result.stdout)
    },
    forwarding: async (socksPort) => {
      try {
        const socket = await Promise.race([
          Bun.connect({ hostname: '127.0.0.1', port: socksPort, socket: { data() {}, open() {} } }),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), 250)),
        ])
        socket.end()
        return true
      } catch {
        return false
      }
    },
    registeredMachineNames: async () => ({
      kind: 'unreadable',
      message: 'machine rows were not supplied by setup planning',
    }),
    ownShortName: () => storedMachineNames()?.shortName ?? null,
  }
}

function installOpenSshRemedy(platform: NodeJS.Platform): string {
  return platform === 'darwin' ? 'brew install openssh' : 'sudo apt install openssh-client'
}

function requiredTool(
  name: 'ssh' | 'ssh-keygen' | 'launchctl',
  deps: SshTunnelApplyDependencies,
): string {
  const path = deps.which(name)
  if (path) return path
  if (name === 'launchctl') {
    if (deps.platform !== 'darwin') throw new Error('launchctl reconciliation requires macOS')
    throw new Error(
      `launchctl is unavailable; restore /bin/launchctl from macOS Recovery, then re-run \`${PLATFORM_SLUG} machine setup apply\``,
    )
  }
  const remedy = installOpenSshRemedy(deps.platform)
  throw new Error(
    `${name} is unavailable; run \`${remedy}\`, then re-run \`${PLATFORM_SLUG} machine setup apply\``,
  )
}

function runOrThrow(deps: SshTunnelApplyDependencies, argv: string[]): CommandResult {
  const result = deps.run(argv)
  if (result.exitCode === 0) return result
  const detail = `${result.stdout}${result.stderr}`.trim()
  throw new Error(
    `${argv.join(' ')} failed${detail ? `: ${detail}` : ''}; fix the reported error, then re-run \`${PLATFORM_SLUG} machine setup apply\``,
  )
}

function parseSshConfiguration(
  alias: string,
  output: string,
): { user: string; hostname: string; port: number } {
  const fields = new Map(
    output
      .split('\n')
      .map((line) => /^([^ ]+) (.+)$/.exec(line.trim()))
      .filter((match): match is RegExpExecArray => match !== null)
      .map((match) => [match[1]!, match[2]!]),
  )
  const user = fields.get('user')
  const hostname = fields.get('hostname')
  const port = Number(fields.get('port'))
  if (!user || !hostname || !Number.isInteger(port) || port < 1 || port > 65_535)
    throw new Error(
      `ssh configuration for ${alias} did not resolve user, hostname and port; repair the alias with \`ssh -G ${alias}\`, then re-run \`${PLATFORM_SLUG} machine setup apply\``,
    )
  return { user, hostname, port }
}

async function readIfPresent(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

async function createKeyOnce(
  tunnel: SshTunnel,
  directory: string,
  keygen: string,
  deps: SshTunnelApplyDependencies,
): Promise<{ keyPath: string; publicKey: string; changed: boolean }> {
  const keyPath = join(directory, `${KEY_PREFIX}${tunnel.name}`)
  const publicPath = `${keyPath}.pub`
  const privatePresent = existsSync(keyPath)
  const publicPresent = existsSync(publicPath)
  if (privatePresent !== publicPresent)
    throw new Error(
      `tunnel key pair for ${tunnel.name} is incomplete; remove ${keyPath} and ${publicPath}, then re-run \`${PLATFORM_SLUG} machine setup apply\``,
    )
  if (!privatePresent) {
    runOrThrow(deps, [keygen, '-q', '-t', 'ed25519', '-N', '', '-f', keyPath])
  }
  const state = lstatSync(keyPath)
  if (state.isSymbolicLink() || !state.isFile())
    throw new Error(
      `tunnel private key is not a regular file: ${keyPath}; remove it, then re-run \`${PLATFORM_SLUG} machine setup apply\``,
    )
  await chmod(keyPath, 0o600)
  return { keyPath, publicKey: await readFile(publicPath, 'utf8'), changed: !privatePresent }
}

async function resolveTunnels(
  tunnels: readonly SshTunnel[],
  directory: string,
  deps: SshTunnelApplyDependencies,
): Promise<{
  tunnels: Array<ResolvedSshTunnel & SshTunnel & { publicKey: string; keyCreated: boolean }>
  changed: boolean
}> {
  if (!tunnels.length) return { tunnels: [], changed: false }
  const ssh = requiredTool('ssh', deps)
  const keygen = requiredTool('ssh-keygen', deps)
  await mkdir(directory, { recursive: true, mode: 0o700 })
  await chmod(directory, 0o700)
  let changed = false
  const resolved = []
  for (const tunnel of tunnels) {
    const key = await createKeyOnce(tunnel, directory, keygen, deps)
    const config = parseSshConfiguration(
      tunnel.alias,
      runOrThrow(deps, [ssh, '-G', tunnel.alias]).stdout,
    )
    changed ||= key.changed
    resolved.push({
      ...tunnel,
      sshPath: ssh,
      keyPath: key.keyPath,
      user: config.user,
      hostname: config.hostname,
      sshPort: config.port,
      publicKey: key.publicKey,
      keyCreated: key.changed,
    })
  }
  return { tunnels: resolved, changed }
}

async function reconcileFile(path: string, content: string | null): Promise<boolean> {
  const current = await readIfPresent(path)
  if (content === null) {
    if (current === null) return false
    await rm(path, { force: true })
    return true
  }
  if (current === content) return false
  await writeFile(path, content, { encoding: 'utf8', mode: 0o644 })
  return true
}

async function managedNames(directory: string, prefix: string, suffix: string): Promise<string[]> {
  try {
    return (await readdir(directory)).filter((name) => isManagedName(name, prefix, suffix))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

function installedArtifact(name: string, text: string | null): InstalledTunnelArtifact {
  const alias = text?.match(/machine\.tunnels alias=([A-Za-z0-9._-]+)/)?.[1] ?? null
  const parsedPort = Number(text?.match(/127\.0\.0\.1:(\d+)/)?.[1])
  return {
    name,
    alias,
    socksPort: Number.isInteger(parsedPort) && parsedPort > 0 ? parsedPort : null,
  }
}

async function installedSupervisorArtifacts(
  deps: SshTunnelApplyDependencies,
): Promise<InstalledTunnelArtifact[]> {
  const directory = deps.platform === 'linux' ? deps.systemdDirectory : deps.launchdDirectory
  const prefix = deps.platform === 'linux' ? SSH_TUNNEL_SYSTEMD_PREFIX : SSH_TUNNEL_LAUNCHD_PREFIX
  const suffix = deps.platform === 'linux' ? '.service' : '.plist'
  const files = (await managedNames(directory, prefix, suffix)).filter(
    (name) => deps.platform !== 'linux' || isTunnelSystemdUnit(name),
  )
  return Promise.all(
    files.map(async (file) =>
      installedArtifact(
        file.slice(prefix.length, -suffix.length),
        await readIfPresent(join(directory, file)),
      ),
    ),
  )
}

async function reconcileSystemd(
  tunnels: readonly ResolvedSshTunnel[],
  deps: SshTunnelApplyDependencies,
  installedArtifacts: readonly InstalledTunnelArtifact[],
  removeNames: ReadonlySet<string>,
): Promise<boolean> {
  const installed = installedArtifacts.map(({ name }) => tunnelSystemdUnitName(name))
  const remove = new Set([...removeNames].map(tunnelSystemdUnitName))
  if (!tunnels.length && !installed.length) return false
  const systemctl = requireSystemdUserManager({
    systemctl: () => deps.which('systemctl'),
    managerAvailable: deps.systemdUserManagerAvailable,
  })
  await mkdir(deps.systemdDirectory, { recursive: true })
  let changed = false
  for (const name of installed.filter((candidate) => remove.has(candidate))) {
    runOrThrow(deps, [systemctl, '--user', 'disable', '--now', name])
    await rm(join(deps.systemdDirectory, name), { force: true })
    changed = true
  }
  const changedUnits: Array<{ name: string; loaded: boolean }> = []
  for (const tunnel of tunnels) {
    const name = tunnelSystemdUnitName(tunnel.name)
    const loaded = deps.loaded('systemd', name)
    if (await reconcileFile(join(deps.systemdDirectory, name), renderTunnelSystemdUnit(tunnel))) {
      changedUnits.push({ name, loaded })
      changed = true
    } else if (!loaded) {
      runOrThrow(deps, [systemctl, '--user', 'enable', '--now', name])
      changed = true
    }
  }
  if (changedUnits.length || remove.size) runOrThrow(deps, [systemctl, '--user', 'daemon-reload'])
  for (const unit of changedUnits) {
    runOrThrow(deps, [systemctl, '--user', 'enable', '--now', unit.name])
    if (unit.loaded) runOrThrow(deps, [systemctl, '--user', 'restart', unit.name])
  }
  return changed
}

async function reconcileLaunchd(
  tunnels: readonly ResolvedSshTunnel[],
  deps: SshTunnelApplyDependencies,
  installedArtifacts: readonly InstalledTunnelArtifact[],
  removeNames: ReadonlySet<string>,
): Promise<boolean> {
  if (deps.platform !== 'darwin') throw new Error('launchd reconciliation requires macOS')
  const controller = requiredTool('launchctl', deps)
  const installed = installedArtifacts.map(({ name }) => `${tunnelLaunchdLabel(name)}.plist`)
  const remove = new Set([...removeNames].map((name) => `${tunnelLaunchdLabel(name)}.plist`))
  if (!tunnels.length && !installed.length) return false
  if (deps.uid === undefined)
    throw new Error(
      `launchd user identity is unavailable; run \`${PLATFORM_SLUG} machine setup apply\` from a logged-in user session`,
    )
  await mkdir(deps.launchdDirectory, { recursive: true })
  let changed = false
  for (const file of installed.filter((candidate) => remove.has(candidate))) {
    const label = file.slice(0, -'.plist'.length)
    if (deps.loaded('launchd', label))
      runOrThrow(deps, [controller, 'bootout', `gui/${deps.uid}/${label}`])
    await rm(join(deps.launchdDirectory, file), { force: true })
    changed = true
  }
  for (const tunnel of tunnels) {
    const label = tunnelLaunchdLabel(tunnel.name)
    const target = join(deps.launchdDirectory, `${label}.plist`)
    const rendered = renderTunnelLaunchdPlist(tunnel)
    const current = await readIfPresent(target)
    const loaded = deps.loaded('launchd', label)
    if (current === rendered && loaded) continue
    if (loaded) runOrThrow(deps, [controller, 'bootout', `gui/${deps.uid}/${label}`])
    await writeFile(target, rendered, { encoding: 'utf8', mode: 0o644 })
    runOrThrow(deps, [controller, 'bootstrap', `gui/${deps.uid}`, target])
    changed = true
  }
  return changed
}

async function registeredTunnelNames(deps: SshTunnelApplyDependencies): Promise<string[]> {
  try {
    const outcome = await deps.registeredMachineNames()
    if (outcome.kind === 'read') return outcome.names
    throw new Error(outcome.message)
  } catch (error) {
    throw new Error(
      `could not read machine rows from the hosted record: ${error instanceof Error ? error.message : String(error)}; run \`${PLATFORM_SLUG} record doctor\`, then retry \`${PLATFORM_SLUG} machine setup apply\``,
    )
  }
}

async function observedTunnelNames(
  tunnels: readonly SshTunnel[],
  deps: SshTunnelApplyDependencies,
): Promise<string[]> {
  const observed: string[] = []
  for (const tunnel of tunnels) {
    const identity =
      deps.platform === 'linux'
        ? tunnelSystemdUnitName(tunnel.name)
        : tunnelLaunchdLabel(tunnel.name)
    const kind = deps.platform === 'linux' ? 'systemd' : 'launchd'
    if (deps.running(kind, identity) && (await deps.forwarding(tunnel.socksPort)))
      observed.push(tunnel.name)
  }
  return observed
}

async function removeDroppedKeys(
  directory: string,
  retainedNames: ReadonlySet<string>,
): Promise<boolean> {
  const installedFiles = await managedNames(directory, KEY_PREFIX, '')
  const installedNames = [
    ...new Set(installedFiles.map((name) => name.slice(KEY_PREFIX.length).replace(/\.pub$/, ''))),
  ]
  const remove = new Set(installedNames.filter((name) => !retainedNames.has(name)))
  let changed = false
  for (const name of installedFiles) {
    if (!remove.has(name.slice(KEY_PREFIX.length).replace(/\.pub$/, ''))) continue
    await rm(join(directory, name), { force: true })
    changed = true
  }
  if (!retainedNames.size) await rm(directory, { recursive: true, force: true })
  return changed
}

export async function applySshTunnels(
  tunnels: readonly SshTunnel[],
  dependencies: Partial<SshTunnelApplyDependencies> = {},
): Promise<SshTunnelApplyResult> {
  const deps = { ...defaultDependencies(), ...dependencies }
  const registeredNames = await registeredTunnelNames(deps)
  validateTunnelMachineNames(tunnels, registeredNames, deps.ownShortName())
  if (deps.platform !== 'linux' && deps.platform !== 'darwin') {
    if (!tunnels.length) return { changed: false, message: null }
    throw new Error(
      `SSH tunnel supervisor is unavailable on ${deps.platform}; clear the declaration with \`${PLATFORM_SLUG} config delete machine.tunnels\`, or run setup on Linux or macOS`,
    )
  }
  const directory = tunnelStateDirectory(deps.stateRoot)
  const installedArtifacts = await installedSupervisorArtifacts(deps)
  const portRefusal = reusedRenamePortRefusal(tunnels, installedArtifacts)
  if (portRefusal) throw new Error(portRefusal)
  const declared = deps.declaredSubdomains()
  const resolved = await resolveTunnels(tunnels, directory, deps)
  const observedNames = await observedTunnelNames(tunnels, deps)
  const decision = decideTunnelArtifactReconciliation({
    desired: tunnels,
    installed: installedArtifacts,
    observedNames,
  })
  const removeNames = new Set(decision.remove)
  const unitsChanged =
    deps.platform === 'linux'
      ? await reconcileSystemd(resolved.tunnels, deps, installedArtifacts, removeNames)
      : await reconcileLaunchd(resolved.tunnels, deps, installedArtifacts, removeNames)
  const pacChanged = await reconcileFile(
    proxyPacPath(deps.stateRoot),
    tunnels.length ? renderTunnelProxyPac(tunnels, declared.subdomains) : null,
  )
  const pacAgentChanged = await reconcilePacAgent(tunnels.length > 0, deps)
  const automaticProxy = await reconcileAutomaticProxy(tunnels.length > 0, deps)
  const retainedNames = new Set([
    ...tunnels.map(({ name }) => name),
    ...installedArtifacts.map(({ name }) => name).filter((name) => !removeNames.has(name)),
  ])
  const keysChanged = await removeDroppedKeys(directory, retainedNames)
  if (!tunnels.length)
    return {
      changed:
        unitsChanged || pacChanged || pacAgentChanged || automaticProxy.changed || keysChanged,
      message: declared.warnings.length ? declared.warnings.join('\n') : null,
    }
  const lines = resolved.tunnels.flatMap((tunnel) =>
    tunnel.keyCreated
      ? [
          `${tunnel.name} ${managedSshFiles.authorizedKeys}: ${tunnelAuthorizedKeysLine(tunnel, tunnel.publicKey, declared.subdomains)}`,
          `${tunnel.name} remote /etc/hosts: ${tunnelRemoteHostsLine(tunnel, declared.subdomains)}`,
        ]
      : [],
  )
  lines.push(...declared.warnings)
  if (automaticProxy.set.length)
    lines.push(`Automatic proxy set to ${TUNNEL_PAC_URL} for: ${automaticProxy.set.join(', ')}`)
  for (const service of automaticProxy.left)
    lines.push(`Automatic proxy left unchanged for ${service.name}: ${service.url}`)
  lines.push(
    `For a browser with its own proxy setting, use ${TUNNEL_PAC_URL}; Firefox also requires network.proxy.socks_remote_dns=true`,
  )
  return {
    changed:
      resolved.changed ||
      unitsChanged ||
      pacChanged ||
      pacAgentChanged ||
      automaticProxy.changed ||
      keysChanged,
    message: lines.join('\n'),
  }
}
