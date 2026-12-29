// concern: local SSH configuration refresh adapter
/** Coordinates the signed listing, refresh lock and local file transaction. */

import { mkdirSync } from 'node:fs'
import { userInfo } from 'node:os'
import { join, resolve } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { bottegaEntryArgv } from '../../../shared/self-spawn.ts'
import { resolveStateRoot } from '../../../shared/state-directory.ts'
import { tryKernelLease } from '../project/project-lock.ts'
import { machineId } from '../record/machine-identity.ts'
import { recordSessionPresent } from '../record/record-session.ts'
import { assertPersistedWriteAllowed } from '../setup/setup-registration-write.ts'
import { refreshExternalKeyBlocks } from './ssh-external-refresh.ts'
import { managedSshFiles } from './ssh-file-layout.ts'
import { snapshotSshFile, writeSshFiles } from './ssh-files.ts'
import { listAcceptedSshHosts } from './ssh-list.ts'
import { renderSshFiles } from './ssh-render.ts'

type RefreshOptions = {
  env?: Record<string, string | undefined>
  list?: typeof listAcceptedSshHosts
  platformBin?: string
  installRoot?: string
  identity?: () => { id: string; user: string }
  external?: typeof refreshExternalKeyBlocks
}

type RefreshResult =
  | { status: 'busy' }
  | {
      status: 'refreshed'
      collisions: string[]
      omitted: string[]
      failures?: string[]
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
    const entries = await (options.list ?? listAcceptedSshHosts)()
    const identity = options.identity?.() ?? { id: machineId(), user: userInfo().username }
    const directory = resolve(env.HOME, '.ssh')
    const hosts = snapshotSshFile(join(directory, managedSshFiles.hosts))
    const known = snapshotSshFile(join(directory, managedSshFiles.knownHosts))
    const config = snapshotSshFile(join(directory, managedSshFiles.config))
    const authorized = snapshotSshFile(join(directory, managedSshFiles.authorizedKeys))
    const plan = renderSshFiles({
      entries,
      machineId: identity.id,
      user: identity.user,
      includePath: hosts.path,
      platformBin: options.platformBin ?? bottegaEntryArgv(PLATFORM_SLUG)[0]!,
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
    const failures = await (options.external ?? refreshExternalKeyBlocks)({
      entries,
      machineId: identity.id,
      root,
    })
    return {
      status: 'refreshed' as const,
      collisions: plan.collisions,
      omitted: plan.omitted,
      failures,
    }
  } finally {
    lease.release()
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
    if (options.failuresOnly) return result.failures?.join('\n') || null
    const notes = [...result.omitted]
    if (result.collisions.length)
      notes.push(`hand-written entries kept for ${result.collisions.join(', ')}`)
    const local = notes.length ? [`SSH refresh: ${notes.join('; ')}`] : []
    return [...local, ...(result.failures ?? [])].join('\n') || null
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return `SSH refresh skipped: ${reason.replace(/[\r\n]+/g, ' ')}; ${retry}`
  }
}
