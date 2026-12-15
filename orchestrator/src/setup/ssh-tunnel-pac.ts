// concern: supervised SSH tunnel PAC endpoint and macOS proxy adapter
/** Owns the long-lived PAC responder and OS adapters; policy stays in ssh-tunnels-policy. */

import { existsSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { startBoundedSync } from '../../../shared/bounded-process.ts'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { resolveStateRoot } from '../../../shared/state-directory.ts'
import { LOCAL_LISTENER_IDLE_TIMEOUT_SECONDS } from '../local-listener.ts'
import {
  type AutomaticProxyAction,
  automaticProxyActions,
  renderTunnelPacLaunchdPlist,
  renderTunnelPacSystemdUnit,
  TUNNEL_PAC_LAUNCHD_LABEL,
  TUNNEL_PAC_NAME,
  TUNNEL_PAC_PORT,
  TUNNEL_PAC_SYSTEMD_UNIT,
  TUNNEL_PAC_URL,
} from './ssh-tunnels-policy.ts'

type CommandResult = { exitCode: number; stdout: string; stderr: string }
export type PacDependencies = {
  platform: NodeJS.Platform
  home: string
  stateRoot: string
  systemdDirectory: string
  launchdDirectory: string
  uid: number | undefined
  which(name: string): string | null
  run(argv: string[]): CommandResult
  loaded(kind: 'systemd' | 'launchd', identity: string): boolean
  platformArgv: string[]
}

async function readIfPresent(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

function runOrThrow(deps: PacDependencies, argv: string[]): CommandResult {
  const result = deps.run(argv)
  if (result.exitCode === 0) return result
  const detail = `${result.stdout}${result.stderr}`.trim()
  throw new Error(
    `${argv.join(' ')} failed${detail ? `: ${detail}` : ''}; fix the reported error, then re-run \`${PLATFORM_SLUG} machine setup apply\``,
  )
}

export function pacAgentPresent(
  platform: NodeJS.Platform,
  systemdDirectory: string,
  launchdDirectory: string,
): boolean {
  return platform === 'linux'
    ? existsSync(join(systemdDirectory, TUNNEL_PAC_SYSTEMD_UNIT))
    : platform === 'darwin' &&
        existsSync(join(launchdDirectory, `${TUNNEL_PAC_LAUNCHD_LABEL}.plist`))
}

function portHolder(deps: PacDependencies): string | null {
  const lsof = deps.which('lsof')
  if (!lsof) return null
  const result = deps.run([lsof, '-nP', `-iTCP:${TUNNEL_PAC_PORT}`, '-sTCP:LISTEN'])
  if (result.exitCode !== 0) return null
  return (
    result.stdout
      .split(/\r?\n/)
      .find((line, index) => index > 0 && line.trim())
      ?.trim() ?? null
  )
}

function refuseOccupiedPort(deps: PacDependencies, kind: 'systemd' | 'launchd', identity: string) {
  if (deps.loaded(kind, identity)) return
  const holder = portHolder(deps)
  if (holder)
    throw new Error(
      `tunnel PAC port ${TUNNEL_PAC_PORT} is held by ${holder}; stop that process, then re-run \`${PLATFORM_SLUG} machine setup apply\``,
    )
}

async function reconcileSystemd(desired: boolean, deps: PacDependencies): Promise<boolean> {
  const target = join(deps.systemdDirectory, TUNNEL_PAC_SYSTEMD_UNIT)
  const present = existsSync(target)
  if (!desired && !present) return false
  const systemctl = deps.which('systemctl')
  if (!systemctl)
    throw new Error('systemctl is unavailable; install systemd user services, then retry')
  if (!desired) {
    runOrThrow(deps, [systemctl, '--user', 'disable', '--now', TUNNEL_PAC_SYSTEMD_UNIT])
    await rm(target, { force: true })
    runOrThrow(deps, [systemctl, '--user', 'daemon-reload'])
    return true
  }
  refuseOccupiedPort(deps, 'systemd', TUNNEL_PAC_SYSTEMD_UNIT)
  await mkdir(deps.systemdDirectory, { recursive: true })
  const rendered = renderTunnelPacSystemdUnit(
    [...deps.platformArgv, 'machine', 'tunnels', 'serve-pac'],
    deps.home,
    deps.stateRoot,
  )
  const current = await readIfPresent(target)
  const loaded = deps.loaded('systemd', TUNNEL_PAC_SYSTEMD_UNIT)
  if (current === rendered && loaded) return false
  if (current !== rendered) await writeFile(target, rendered, { encoding: 'utf8', mode: 0o644 })
  runOrThrow(deps, [systemctl, '--user', 'daemon-reload'])
  runOrThrow(deps, [systemctl, '--user', 'enable', '--now', TUNNEL_PAC_SYSTEMD_UNIT])
  if (loaded) runOrThrow(deps, [systemctl, '--user', 'restart', TUNNEL_PAC_SYSTEMD_UNIT])
  return true
}

async function reconcileLaunchd(desired: boolean, deps: PacDependencies): Promise<boolean> {
  if (deps.platform !== 'darwin') throw new Error('launchd PAC reconciliation requires macOS')
  const target = join(deps.launchdDirectory, `${TUNNEL_PAC_LAUNCHD_LABEL}.plist`)
  const present = existsSync(target)
  if (!desired && !present) return false
  const launchctl = deps.which('launchctl')
  if (!launchctl || deps.uid === undefined)
    throw new Error(
      'launchd user service control is unavailable; run setup from a logged-in macOS session',
    )
  const loaded = deps.loaded('launchd', TUNNEL_PAC_LAUNCHD_LABEL)
  if (!desired) {
    if (deps.platform !== 'darwin') throw new Error('launchd PAC reconciliation requires macOS')
    if (loaded)
      runOrThrow(deps, [launchctl, 'bootout', `gui/${deps.uid}/${TUNNEL_PAC_LAUNCHD_LABEL}`])
    await rm(target, { force: true })
    return true
  }
  refuseOccupiedPort(deps, 'launchd', TUNNEL_PAC_LAUNCHD_LABEL)
  await mkdir(deps.launchdDirectory, { recursive: true })
  const rendered = renderTunnelPacLaunchdPlist(
    [...deps.platformArgv, 'machine', 'tunnels', 'serve-pac'],
    deps.home,
    deps.stateRoot,
  )
  const current = await readIfPresent(target)
  if (current === rendered && loaded) return false
  if (deps.platform !== 'darwin') throw new Error('launchd PAC reconciliation requires macOS')
  if (loaded)
    runOrThrow(deps, [launchctl, 'bootout', `gui/${deps.uid}/${TUNNEL_PAC_LAUNCHD_LABEL}`])
  await writeFile(target, rendered, { encoding: 'utf8', mode: 0o644 })
  runOrThrow(deps, [launchctl, 'bootstrap', `gui/${deps.uid}`, target])
  return true
}

export async function reconcilePacAgent(desired: boolean, deps: PacDependencies): Promise<boolean> {
  return deps.platform === 'linux'
    ? reconcileSystemd(desired, deps)
    : reconcileLaunchd(desired, deps)
}

function enabledNetworkServices(output: string): string[] {
  return output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('An asterisk') && !line.startsWith('*'))
}

function proxyUrl(output: string): string {
  const value = /^URL:\s*(.*)$/m.exec(output)?.[1]?.trim() ?? ''
  return value === '(null)' ? '' : value
}

export async function reconcileAutomaticProxy(
  desired: boolean,
  deps: PacDependencies,
): Promise<{
  changed: boolean
  left: Extract<AutomaticProxyAction, { kind: 'leave' }>[]
  set: string[]
}> {
  if (deps.platform !== 'darwin') return { changed: false, left: [], set: [] }
  const networksetup = deps.which('networksetup')
  if (!networksetup)
    throw new Error('networksetup is unavailable; restore macOS network tools, then re-run setup')
  const names = enabledNetworkServices(
    runOrThrow(deps, [networksetup, '-listallnetworkservices']).stdout,
  )
  const services = names.map((name) => ({
    name,
    url: proxyUrl(runOrThrow(deps, [networksetup, '-getautoproxyurl', name]).stdout),
  }))
  const oldUrl = `file://${join(deps.stateRoot, TUNNEL_PAC_NAME)}`
  const actions = automaticProxyActions(services, desired, oldUrl)
  for (const action of actions) {
    if (action.kind === 'leave') continue
    if (action.kind === 'set') {
      runOrThrow(deps, [networksetup, '-setautoproxyurl', action.name, TUNNEL_PAC_URL])
      runOrThrow(deps, [networksetup, '-setautoproxystate', action.name, 'on'])
    } else {
      runOrThrow(deps, [networksetup, '-setautoproxystate', action.name, 'off'])
      runOrThrow(deps, [networksetup, '-setautoproxyurl', action.name, ''])
    }
  }
  return {
    changed: actions.some(({ kind }) => kind !== 'leave'),
    left: actions.filter(
      (action): action is Extract<AutomaticProxyAction, { kind: 'leave' }> =>
        action.kind === 'leave',
    ),
    set: actions.filter((action) => action.kind === 'set').map(({ name }) => name),
  }
}

export async function serveTunnelPac(stateRoot = resolveStateRoot(process.env)): Promise<never> {
  const path = join(stateRoot, TUNNEL_PAC_NAME)
  try {
    Bun.serve({
      hostname: '127.0.0.1',
      port: TUNNEL_PAC_PORT,
      idleTimeout: LOCAL_LISTENER_IDLE_TIMEOUT_SECONDS,
      fetch: (request) => tunnelPacResponse(path, request),
    })
  } catch (error) {
    const lsof = Bun.which('lsof')
    const holder = lsof
      ? startBoundedSync([lsof, '-nP', `-iTCP:${TUNNEL_PAC_PORT}`, '-sTCP:LISTEN'], {
          budget: 'process-table',
        })
          .stdout.split(/\r?\n/)
          .find((line, index) => index > 0 && line.trim())
      : undefined
    throw new Error(
      `tunnel PAC port ${TUNNEL_PAC_PORT} could not be bound${holder ? `; held by ${holder.trim()}` : `: ${String((error as Error).message ?? error)}`}; stop the process holding the port, then re-run \`${PLATFORM_SLUG} machine setup apply\``,
    )
  }
  return await new Promise<never>(() => {})
}

export async function tunnelPacResponse(path: string, request: Request): Promise<Response> {
  if (new URL(request.url).pathname !== '/proxy.pac')
    return new Response('Not Found', { status: 404 })
  try {
    return new Response(await readFile(path), {
      headers: { 'content-type': 'application/x-ns-proxy-autoconfig' },
    })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return new Response('Not Found', { status: 404 })
    throw error
  }
}
