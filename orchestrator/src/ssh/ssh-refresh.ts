// concern: local SSH configuration refresh adapter
/** Coordinates the signed listing, refresh lock and local file transaction. */

import { mkdirSync, readFileSync } from 'node:fs'
import { userInfo } from 'node:os'
import { join, resolve } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { bottegaEntryArgv } from '../../../shared/self-spawn.ts'
import { resolveStateRoot } from '../../../shared/state-directory.ts'
import { readRememberedTrustLogHead } from '../../../shared/trust-log-head.ts'
import { tryKernelLease } from '../project/project-lock.ts'
import { machineId } from '../record/machine-identity.ts'
import { recordSessionPresent } from '../record/record-session.ts'
import { assertPersistedWriteAllowed } from '../setup/setup-registration-write.ts'
import { declaredTunnelSubdomains } from '../setup/ssh-tunnel-subdomains.ts'
import { applySshTunnels } from '../setup/ssh-tunnels.ts'
import { sshSupportsCommandMatch } from './ssh-command-match-probe.ts'
import { refreshExternalKeyBlocks } from './ssh-external-refresh.ts'
import { managedSshFiles } from './ssh-file-layout.ts'
import { snapshotSshFile, writeSshFiles } from './ssh-files.ts'
import { listAcceptedSshHosts, refreshableSshEntries } from './ssh-list.ts'
import { renderSshFiles, tunnelLoopbackNote } from './ssh-render.ts'

type RefreshOptions = {
  env?: Record<string, string | undefined>
  list?: typeof listAcceptedSshHosts
  platformBin?: string
  installRoot?: string
  identity?: () => { id: string; user: string }
  external?: typeof refreshExternalKeyBlocks
  reconcileTunnels?: typeof applySshTunnels
  tunnelSubdomains?: () => ReturnType<typeof declaredTunnelSubdomains>
  hostsText?: () => string
}

type RefreshResult =
  | { status: 'busy' }
  | {
      status: 'refreshed'
      collisions: string[]
      omitted: string[]
      failures?: string[]
      tunnelMessage?: string
    }

export async function refreshSshFiles(options: RefreshOptions = {}): Promise<RefreshResult> {
  const env = options.env ?? process.env
  if (!env.HOME) throw new Error('HOME is unset; set HOME before refreshing SSH')
  if (!options.platformBin) assertPersistedWriteAllowed('SSH wake hooks', options.installRoot)
  const root = resolveStateRoot(env)
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const lease = tryKernelLease(join(root, 'ssh-refresh.lock'), true)
  if (!lease) return { status: 'busy' as const }
  try {
    const list = options.list ?? listAcceptedSshHosts
    const entries = await list()
    const identity = options.identity?.() ?? { id: machineId(), user: userInfo().username }
    const directory = resolve(env.HOME, '.ssh')
    const hosts = snapshotSshFile(join(directory, managedSshFiles.hosts))
    const known = snapshotSshFile(join(directory, managedSshFiles.knownHosts))
    const config = snapshotSshFile(join(directory, managedSshFiles.config))
    const authorized = snapshotSshFile(join(directory, managedSshFiles.authorizedKeys))
    const declared = entries.some(
      (entry) => entry.status === 'accepted' && entry.tunnelPublicKeys.length,
    )
      ? (options.tunnelSubdomains ?? declaredTunnelSubdomains)()
      : undefined
    const plan = renderSshFiles({
      entries,
      machineId: identity.id,
      user: identity.user,
      includePath: hosts.path,
      platformBin: options.platformBin ?? bottegaEntryArgv(PLATFORM_SLUG)[0]!,
      commandMatch: sshSupportsCommandMatch(env),
      tunnelSubdomains: declared?.subdomains,
      config,
      authorized,
    })
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    writeSshFiles([
      { ...hosts, next: plan.hosts, ownerOnly: true },
      { ...known, next: plan.known, ownerOnly: true },
      { ...config, next: plan.config, backup: true },
      { ...authorized, next: plan.authorized, backup: true },
    ])
    const ownSpace = refreshableSshEntries(entries).find(
      (entry) => entry.machineId === identity.id,
    )?.spaceId
    const failures = await (options.external ?? refreshExternalKeyBlocks)({
      entries,
      relist: list,
      machineId: identity.id,
      root,
      trustHead: ownSpace ? readRememberedTrustLogHead(ownSpace, env) : null,
    })
    let tunnelMessage: string | null = null
    try {
      const tunnelResult = await (options.reconcileTunnels ?? applySshTunnels)(
        undefined,
        declared ? { declaredSubdomains: () => declared } : {},
        {
          kind: 'refresh',
          entries,
          machineId: identity.id,
          env,
        },
      )
      tunnelMessage = tunnelResult.message
    } catch (error) {
      failures.push(
        `SSH tunnel reconciliation: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    const notes = [...plan.omitted, ...(declared?.warnings ?? [])]
    if (plan.tunnelNames.length) addTunnelLoopbackNote(plan.tunnelNames, notes, options.hostsText)
    return {
      status: 'refreshed' as const,
      collisions: plan.collisions,
      omitted: notes,
      failures,
      ...(tunnelMessage ? { tunnelMessage } : {}),
    }
  } finally {
    lease.release()
  }
}

function addTunnelLoopbackNote(
  names: readonly string[],
  notes: string[],
  hostsText = () => readFileSync('/etc/hosts', 'utf8'),
): void {
  try {
    const note = tunnelLoopbackNote(names, hostsText())
    if (note) notes.push(note)
  } catch (error) {
    notes.push(`SSH tunnel loopback names could not be checked in /etc/hosts: ${String(error)}`)
  }
}

/** The scheduled caller asks for failures only, so a standing condition is not logged every few minutes. */
export async function bestEffortRefreshSshFiles(
  options: {
    sessionPresent?: boolean
    failuresOnly?: boolean
    refresh?: typeof refreshSshFiles
  } = {},
): Promise<string | null> {
  const retry = `retry ${PLATFORM_SLUG} machine update`
  try {
    if (!(options.sessionPresent ?? recordSessionPresent())) return null
    const result = await (options.refresh ?? refreshSshFiles)()
    if (result.status === 'busy') return `SSH refresh skipped: another refresh is running; ${retry}`
    if (options.failuresOnly)
      return [...(result.failures ?? []), result.tunnelMessage].filter(Boolean).join('\n') || null
    const notes = [...result.omitted]
    if (result.collisions.length)
      notes.push(`hand-written entries kept for ${result.collisions.join(', ')}`)
    const local = notes.length ? [`SSH refresh: ${notes.join('; ')}`] : []
    return (
      [...local, ...(result.failures ?? []), result.tunnelMessage].filter(Boolean).join('\n') ||
      null
    )
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return `SSH refresh skipped: ${reason.replace(/[\r\n]+/g, ' ')}; ${retry}`
  }
}
