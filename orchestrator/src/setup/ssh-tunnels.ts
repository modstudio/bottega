// concern: setup declared SSH tunnels
/** Reconciles dynamic per-host tunnel state without writing to any remote host. */

import { existsSync, readdirSync } from 'node:fs'
import { mkdir, readdir, readFile, rm, rmdir, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { startBoundedSync } from '../../../shared/bounded-process.ts'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { readMachineValue } from '../../../shared/machine-config.ts'
import { bottegaEntryArgv } from '../../../shared/self-spawn.ts'
import { resolveStateRoot } from '../../../shared/state-directory.ts'
import { machineId } from '../record/machine-identity.ts'
import { managedSshFiles } from '../ssh/ssh-file-layout.ts'
import { type ListedSshHost, listAcceptedSshHosts, refreshableSshEntries } from '../ssh/ssh-list.ts'
import {
  readOrCreateSshTunnelKey,
  removeSshTunnelKey,
  sshTunnelKeyPath,
} from '../ssh/ssh-tunnel-key.ts'
import { resolveTunnelTargets, tunnelBrowserRoutes, tunnelHost } from '../ssh/ssh-tunnel-targets.ts'
import {
  requireSystemdUserManager,
  systemdUserManagerAvailable,
} from './setup-systemd-schedules.ts'
import { pacAgentPresent, reconcileAutomaticProxy, reconcilePacAgent } from './ssh-tunnel-pac.ts'
import { type DeclaredTunnelSubdomains, declaredTunnelSubdomains } from './ssh-tunnel-subdomains.ts'
import {
  type InstalledTunnelArtifact,
  parseTunnelMarker,
  parseTunnels,
  type ResolvedSshTunnel,
  recordedTunnelIds,
  renderTunnelLaunchdPlist,
  renderTunnelProxyPac,
  renderTunnelSystemdUnit,
  SSH_TUNNEL_LAUNCHD_PREFIX,
  SSH_TUNNEL_SYSTEMD_PREFIX,
  TUNNEL_PAC_NAME,
  TUNNEL_PAC_SYSTEMD_UNIT,
  TUNNEL_PAC_URL,
  type TunnelDeclaration,
  type TunnelTarget,
  tunnelDeclarationRefusal,
  tunnelDeclarationText,
  tunnelLaunchdLabel,
  tunnelSystemdUnitName,
  tunnelUnitName,
  undeclaredTunnelUnits,
} from './ssh-tunnels-policy.ts'

export type SshTunnelPlanFact = {
  tunnels: TunnelDeclaration[]
  residue: boolean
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
  listHosts: typeof listAcceptedSshHosts
  machineId(): string
  tunnelKey: typeof readOrCreateSshTunnelKey
  platformArgv: string[]
  declaredSubdomains(): DeclaredTunnelSubdomains
}

function tunnelStateDirectory(stateRoot: string): string {
  return join(stateRoot, 'ssh-tunnels')
}

function hasSharedKey(stateRoot: string): boolean {
  const path = sshTunnelKeyPath(stateRoot)
  return existsSync(path) || existsSync(`${path}.pub`)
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
  const tunnels = parseTunnels(readMachineValue('machine.tunnels', environment))
  const stateRoot = resolveStateRoot(environment)
  const { systemdDirectory, launchdDirectory } = supervisorDirectories(environment)
  const residue =
    existsSync(proxyPacPath(stateRoot)) ||
    hasSharedKey(stateRoot) ||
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
  return { tunnels, residue }
}

function defaultDependencies(
  environment: Record<string, string | undefined>,
): SshTunnelApplyDependencies {
  const stateRoot = resolveStateRoot(environment)
  const { home, systemdDirectory, launchdDirectory } = supervisorDirectories(environment)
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
    listHosts: listAcceptedSshHosts,
    machineId,
    tunnelKey: readOrCreateSshTunnelKey,
  }
}

function installOpenSshRemedy(platform: NodeJS.Platform): string {
  return platform === 'darwin' ? 'brew install openssh' : 'sudo apt install openssh-client'
}

function requiredTool(name: 'ssh' | 'launchctl', deps: SshTunnelApplyDependencies): string {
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

async function readIfPresent(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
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
    files.map(async (file) => ({
      name: file.slice(prefix.length, -suffix.length),
      marker: parseTunnelMarker((await readIfPresent(join(directory, file))) ?? ''),
    })),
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
  const changedUnits: ChangedSystemdUnit[] = []
  for (const tunnel of tunnels) {
    const name = tunnelSystemdUnitName(tunnel.name)
    const loaded = deps.loaded('systemd', name)
    const path = join(deps.systemdDirectory, name)
    const previous = await readIfPresent(path)
    if (await reconcileFile(path, renderTunnelSystemdUnit(tunnel))) {
      changedUnits.push({ name, path, loaded, previous })
      changed = true
    } else if (!loaded) {
      runOrThrow(deps, [systemctl, '--user', 'enable', '--now', name])
      changed = true
    }
  }
  if (changedUnits.length || remove.size) await activateSystemdUnits(changedUnits, systemctl, deps)
  return changed
}

type ChangedSystemdUnit = { name: string; path: string; loaded: boolean; previous: string | null }

/** A unit that was not activated gets its old text back, so the next pass sees the change again. */
async function activateSystemdUnits(
  units: readonly ChangedSystemdUnit[],
  systemctl: string,
  deps: SshTunnelApplyDependencies,
): Promise<void> {
  const pending = [...units]
  try {
    runOrThrow(deps, [systemctl, '--user', 'daemon-reload'])
    for (const unit of units) {
      runOrThrow(deps, [systemctl, '--user', 'enable', '--now', unit.name])
      if (unit.loaded) runOrThrow(deps, [systemctl, '--user', 'restart', unit.name])
      pending.shift()
    }
  } catch (error) {
    for (const { path, previous } of pending) await reconcileFile(path, previous)
    throw error
  }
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
    if (current !== rendered) await writeFile(target, rendered, { encoding: 'utf8', mode: 0o644 })
    runOrThrow(deps, [controller, 'bootstrap', `gui/${deps.uid}`, target])
    changed = true
  }
  return changed
}

type TunnelScope =
  | { kind: 'setup' }
  | {
      kind: 'refresh'
      entries: readonly ListedSshHost[]
      machineId: string
      env: Record<string, string | undefined>
    }

function setupMessages(
  routes: boolean,
  declared: DeclaredTunnelSubdomains,
  automaticProxy: Awaited<ReturnType<typeof reconcileAutomaticProxy>>,
): string | null {
  const lines = [...declared.warnings]
  if (automaticProxy.set.length)
    lines.push(`Automatic proxy set to ${TUNNEL_PAC_URL} for: ${automaticProxy.set.join(', ')}`)
  for (const service of automaticProxy.left)
    lines.push(`Automatic proxy left unchanged for ${service.name}: ${service.url}`)
  if (routes)
    lines.push(
      `For a browser with its own proxy setting, use ${TUNNEL_PAC_URL}; Firefox also requires network.proxy.socks_remote_dns=true`,
    )
  return lines.join('\n') || null
}

function supportsTunnelUnits(platform: NodeJS.Platform, count: number): boolean {
  if (platform === 'linux' || platform === 'darwin') return true
  if (!count) return false
  throw new Error(
    `SSH tunnel supervisor is unavailable on ${platform}; clear the declaration with \`${PLATFORM_SLUG} config delete machine.tunnels\`, or run setup on Linux or macOS`,
  )
}

export async function applySshTunnels(
  declarations: readonly TunnelDeclaration[] | undefined,
  dependencies: Partial<SshTunnelApplyDependencies> = {},
  scope: TunnelScope = { kind: 'setup' },
): Promise<SshTunnelApplyResult> {
  const refresh = scope.kind === 'refresh' ? scope : null
  const env = refresh?.env ?? process.env
  const deps = { ...defaultDependencies(env), ...dependencies }
  const tunnels = declarations ?? parseTunnels(readMachineValue('machine.tunnels', env))
  const unchanged = { changed: false, message: null }
  if (!supportsTunnelUnits(deps.platform, tunnels.length)) return unchanged
  const installed = await installedSupervisorArtifacts(deps)
  const marked = installed.filter((unit) => unit.marker)
  if (refresh) refuseUnmarkedUnit(tunnels, installed, deps.platform)
  // The key goes last, so a key that is still here means an earlier cleanup did not finish.
  const hasTunnelState = tunnels.length > 0 || marked.length > 0 || hasSharedKey(deps.stateRoot)
  if (refresh && !hasTunnelState) return unchanged
  const { targets, missing } = await tunnelTargets(tunnels, marked, deps, refresh)
  const routes = tunnelBrowserRoutes(targets)
  const declared = deps.declaredSubdomains()
  const { key, resolved } = prepareTunnelUnits(targets, deps)
  const owned = refresh ? marked : installed
  const removeNames = new Set(
    undeclaredTunnelUnits(refresh ? targets.map(({ declaration }) => declaration) : tunnels, owned),
  )
  const unitsChanged =
    deps.platform === 'linux'
      ? await reconcileSystemd(resolved, deps, owned, removeNames)
      : await reconcileLaunchd(resolved, deps, owned, removeNames)
  const proxy = await applyTunnelProxy(routes, declared, deps, Boolean(refresh))
  const removedKey = !tunnels.length && removeSshTunnelKey(deps.stateRoot)
  const removedDirectory = !tunnels.length && (await removeEmptyTunnelDirectory(deps.stateRoot))
  return {
    changed:
      Boolean(key?.created) || unitsChanged || proxy.changed || removedKey || removedDirectory,
    message: refresh
      ? missing
          .filter((declaration) =>
            marked.some(({ marker }) => marker?.declaration === tunnelDeclarationText(declaration)),
          )
          .map(
            (declaration) =>
              `SSH tunnel ${tunnelDeclarationText(declaration)} stopped. It returns with the host. Edit machine.tunnels to drop it.`,
          )
          .join('\n') || null
      : setupMessages(routes.length > 0, declared, proxy.automatic),
  }
}

function refuseUnmarkedUnit(
  tunnels: readonly TunnelDeclaration[],
  installed: readonly InstalledTunnelArtifact[],
  platform: NodeJS.Platform,
): void {
  const unmarked = new Set(installed.filter(({ marker }) => !marker).map(({ name }) => name))
  const conflict = tunnels.find((tunnel) => unmarked.has(tunnelUnitName(tunnel)))
  if (!conflict) return
  const unitName = platform === 'linux' ? tunnelSystemdUnitName : tunnelLaunchdLabel
  throw new Error(
    `machine.tunnels ${tunnelDeclarationText(conflict)} conflicts with unmarked unit ${unitName(tunnelUnitName(conflict))}; run \`${PLATFORM_SLUG} machine setup apply --yes\``,
  )
}

async function tunnelTargets(
  declarations: readonly TunnelDeclaration[],
  installed: readonly InstalledTunnelArtifact[],
  deps: SshTunnelApplyDependencies,
  refresh: Extract<TunnelScope, { kind: 'refresh' }> | null,
) {
  const entries = refresh?.entries ?? (declarations.length ? await deps.listHosts() : [])
  if (refresh && !entries.length) throw new Error('the record has no SSH host entries')
  const accepted = refreshableSshEntries(entries)
  if (!declarations.length) return { targets: [], missing: [] }
  const ids = recordedTunnelIds(declarations, installed)
  const missing: TunnelDeclaration[] = []
  const retired = entries.filter(({ reason }) => reason === 'signer-revoked')
  const available = declarations.filter((declaration) => {
    if (tunnelHost(declaration, accepted, ids)) return true
    if (!refresh) {
      if (tunnelHost(declaration, retired, ids))
        throw tunnelDeclarationRefusal(tunnelDeclarationText(declaration), 'targets a retired host')
      return true
    }
    missing.push(declaration)
    return false
  })
  const targets = available.length
    ? resolveTunnelTargets(available, accepted, ids, refresh?.machineId ?? deps.machineId())
    : []
  return { targets, missing }
}

function prepareTunnelUnits(targets: readonly TunnelTarget[], deps: SshTunnelApplyDependencies) {
  if (!targets.length) return { key: null, resolved: [] }
  const sshPath = requiredTool('ssh', deps)
  const key = deps.tunnelKey(deps.stateRoot)
  const knownHosts = join(deps.home, '.ssh', managedSshFiles.knownHosts)
  const resolved: ResolvedSshTunnel[] = targets.map((target) => ({
    ...target,
    target,
    name: tunnelUnitName(target.declaration),
    sshPath,
    keyPath: key.privatePath,
    knownHosts,
  }))
  return { key, resolved }
}

async function applyTunnelProxy(
  routes: ReturnType<typeof tunnelBrowserRoutes>,
  declared: DeclaredTunnelSubdomains,
  deps: SshTunnelApplyDependencies,
  refresh: boolean,
) {
  const hasRoutes = routes.length > 0
  const fileChanged = await reconcileFile(
    proxyPacPath(deps.stateRoot),
    hasRoutes ? renderTunnelProxyPac(routes, declared.subdomains) : null,
  )
  const agentChanged = await reconcilePacAgent(hasRoutes, deps)
  const automatic = refresh
    ? { changed: false, set: [], left: [] }
    : await reconcileAutomaticProxy(hasRoutes, deps)
  return { changed: fileChanged || agentChanged || automatic.changed, automatic }
}

async function removeEmptyTunnelDirectory(stateRoot: string): Promise<boolean> {
  try {
    await rmdir(tunnelStateDirectory(stateRoot))
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== 'ENOENT' && code !== 'ENOTEMPTY' && code !== 'EEXIST') throw error
    return false
  }
}
