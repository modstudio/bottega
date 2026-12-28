// concern: local SSH configuration refresh adapter
/** Coordinates the signed listing, refresh lock and local file transaction. */

import { dlopen, FFIType } from 'bun:ffi'
import { closeSync, mkdirSync, openSync } from 'node:fs'
import { userInfo } from 'node:os'
import { join, resolve } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { resolveStateRoot } from '../../../shared/state-directory.ts'
import { machineId } from '../record/machine-identity.ts'
import { recordSessionPresent } from '../record/record-session.ts'
import { snapshotSshFile, writeSshFiles } from './ssh-files.ts'
import { listAcceptedSshHosts } from './ssh-list.ts'
import { renderSshFiles } from './ssh-render.ts'

const {
  symbols: { flock },
} = dlopen(process.platform === 'darwin' ? '/usr/lib/libSystem.B.dylib' : 'libc.so.6', {
  flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
})
const exclusiveNonblocking = 2 | 4

type RefreshOptions = {
  env?: Record<string, string | undefined>
  list?: typeof listAcceptedSshHosts
  identity?: () => { id: string; user: string }
}

export async function refreshSshFiles(options: RefreshOptions = {}) {
  const env = options.env ?? process.env
  if (!env.HOME) throw new Error('HOME is unset; set HOME before refreshing SSH')
  const root = resolveStateRoot(env)
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const lock = openSync(join(root, 'ssh-refresh.lock'), 'a', 0o600)
  try {
    if (flock(lock, exclusiveNonblocking) !== 0) return { status: 'busy' as const }
    const entries = await (options.list ?? listAcceptedSshHosts)()
    const identity = options.identity?.() ?? { id: machineId(), user: userInfo().username }
    const directory = resolve(env.HOME, '.ssh')
    const hosts = snapshotSshFile(join(directory, `${PLATFORM_SLUG}_hosts`))
    const known = snapshotSshFile(join(directory, `known_hosts_${PLATFORM_SLUG}`))
    const config = snapshotSshFile(join(directory, 'config'))
    const authorized = snapshotSshFile(join(directory, 'authorized_keys'))
    const plan = renderSshFiles({
      entries,
      machineId: identity.id,
      user: identity.user,
      includePath: hosts.path,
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
    return { status: 'refreshed' as const, collisions: plan.collisions, omitted: plan.omitted }
  } finally {
    closeSync(lock)
  }
}

export async function bestEffortRefreshSshFiles(sessionPresent?: boolean): Promise<string | null> {
  const retry = `retry ${PLATFORM_SLUG} machine update`
  try {
    if (!(sessionPresent ?? recordSessionPresent())) return null
    const result = await refreshSshFiles()
    if (result.status === 'busy') return `SSH refresh skipped: another refresh is running; ${retry}`
    const notes = [...result.omitted]
    if (result.collisions.length)
      notes.push(`hand-written entries kept for ${result.collisions.join(', ')}`)
    return notes.length ? `SSH refresh: ${notes.join('; ')}` : null
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return `SSH refresh skipped: ${reason.replace(/[\r\n]+/g, ' ')}; ${retry}`
  }
}
