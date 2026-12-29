// concern: scheduled reconciliation of external SSH key blocks
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { SerializedSshHostEntry, SshLogin } from '../../../shared/ssh-host-entry.ts'
import { resolveStateRoot } from '../../../shared/state-directory.ts'
import { externalKeyBody, requireAddress } from './ssh-external-policy.ts'
import { transactKeyBlock } from './ssh-key-transaction.ts'
import { openKeySession, probeKeyLogin } from './ssh-key-transport.ts'
import type { ListedSshHost } from './ssh-list.ts'
import { allowed } from './ssh-render.ts'

const hour = 60 * 60 * 1_000
type State = { applied?: string; retryAt?: number }

function readState(path: string): State {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as State
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw error
  }
}

function writeState(path: string, state: State): void {
  const next = `${path}.${Bun.randomUUIDv7()}`
  try {
    writeFileSync(next, JSON.stringify(state), { flag: 'wx', mode: 0o600 })
    renameSync(next, path)
  } finally {
    rmSync(next, { force: true })
  }
}

function blockHash(body: string) {
  return createHash('sha256').update(body).digest('hex')
}

export function noteExternalKeyBlock(id: string, user: string, body: string | null): void {
  const directory = join(resolveStateRoot(process.env), 'ssh-external')
  const path = join(directory, `${id}-${user}.json`)
  if (body === null) {
    rmSync(path, { force: true })
  } else {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    writeState(path, { applied: blockHash(body) })
  }
}

async function refreshLogin(input: {
  host: SerializedSshHostEntry
  own: SerializedSshHostEntry
  hosts: readonly SerializedSshHostEntry[]
  login: SshLogin
  directory: string
  apply: typeof transactKeyBlock
  now(): number
}) {
  const { host, own, hosts, login, directory, apply, now } = input
  const path = join(directory, `${host.id}-${login.user}.json`)
  const body = externalKeyBody(hosts, host, login)
  const hash = blockHash(body)
  const state = readState(path)
  if (state.applied === hash || (state.retryAt ?? 0) > now()) return
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  try {
    const target = { address: requireAddress(host, own), user: login.user, hostKey: host.hostKey }
    await apply({
      open: () => openKeySession(target),
      body,
      async verify() {
        if ((await probeKeyLogin(target)) !== 'accepted')
          throw new Error('fresh machine-key login refused')
      },
      retry: `${PLATFORM_SLUG} machine update`,
    })
  } catch (error) {
    writeState(path, { ...state, retryAt: now() + hour })
    throw error
  }
  writeState(path, { applied: hash })
}

export async function refreshExternalKeyBlocks(input: {
  entries: readonly ListedSshHost[]
  machineId: string
  root: string
  apply?: typeof transactKeyBlock
  now?: () => number
}): Promise<string[]> {
  const { entries, machineId, root, apply = transactKeyBlock, now = Date.now } = input
  const hosts = entries.filter((entry) => entry.status === 'accepted')
  const own = hosts.find((host) => host.machineId === machineId)
  if (!own) return []
  const messages: string[] = []
  const directory = join(root, 'ssh-external')
  for (const host of hosts.filter((entry) => entry.machineId !== machineId)) {
    for (const login of host.logins) {
      if (login.kind !== 'external' || !allowed(login, machineId)) continue
      const destination = `${login.user}@${host.name}`
      try {
        await refreshLogin({ host, own, hosts, login, directory, apply, now })
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        messages.push(`SSH external refresh ${destination}: ${reason.replace(/[\r\n]+/g, ' ')}`)
      }
    }
  }
  return messages
}
