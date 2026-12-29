// concern: scheduled reconciliation of external SSH key blocks
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { SerializedSshHostEntry, SshLogin } from '../../../shared/ssh-host-entry.ts'
import { externalKeyBody, requireAddress } from './ssh-external-policy.ts'
import {
  blockHash,
  externalBlockStatePath,
  readExternalBlockState,
  writeExternalBlockState,
} from './ssh-external-state.ts'
import { transactKeyBlock } from './ssh-key-transaction.ts'
import { openKeySession, probeKeyLogin } from './ssh-key-transport.ts'
import { acceptedEntries, type ListedSshHost } from './ssh-list.ts'
import { allowed } from './ssh-render.ts'

const hour = 60 * 60 * 1_000

async function refreshLogin(input: {
  host: SerializedSshHostEntry
  own: SerializedSshHostEntry
  hosts: readonly SerializedSshHostEntry[]
  login: SshLogin
  root: string
  trustHead: Uint8Array | null
  apply: typeof transactKeyBlock
  now(): number
}) {
  const { host, own, hosts, login, root, trustHead, apply, now } = input
  const path = externalBlockStatePath(root, host.id, login.user)
  const body = externalKeyBody(hosts, host, login)
  const hash = blockHash(body, trustHead)
  const state = readExternalBlockState(path)
  if (state.applied === hash || (state.retryAt ?? 0) > now()) return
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
    writeExternalBlockState(path, { ...state, retryAt: now() + hour })
    throw error
  }
  writeExternalBlockState(path, { applied: hash })
}

export async function refreshExternalKeyBlocks(input: {
  entries: readonly ListedSshHost[]
  machineId: string
  root: string
  trustHead: Uint8Array | null
  apply?: typeof transactKeyBlock
  now?: () => number
}): Promise<string[]> {
  const { entries, machineId, root, trustHead, apply = transactKeyBlock, now = Date.now } = input
  const hosts = acceptedEntries(entries, { skipRefused: true })
  const own = hosts.find((host) => host.machineId === machineId)
  if (!own) return []
  const messages: string[] = []
  for (const host of hosts.filter((entry) => entry.machineId !== machineId)) {
    for (const login of host.logins) {
      if (login.kind !== 'external' || !allowed(login, machineId)) continue
      const destination = `${login.user}@${host.name}`
      try {
        await refreshLogin({ host, own, hosts, login, root, trustHead, apply, now })
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        messages.push(`SSH external refresh ${destination}: ${reason.replace(/[\r\n]+/g, ' ')}`)
      }
    }
  }
  return messages
}
