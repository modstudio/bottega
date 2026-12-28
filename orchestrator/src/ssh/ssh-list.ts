// concern: SSH host listing service
/** Reads every page and verified trust state before presenting accepted signed entries. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { ConfigClient } from '../../../shared/config-client.ts'
import { refusal } from '../../../shared/refusal.ts'
import { verifiedTrustLogForSpace } from '../../../shared/trust-log-keys.ts'
import { type RecordApiClient, recordApiClient } from '../record/record-api-client.ts'
import type { StoredSshHost } from '../record/record-api-client-ssh-host.ts'
import { RefusalError } from '../refusal-error.ts'
import { hostedConfigClient } from '../config/hosted-config-call-outcome.ts'
import { collidingSshHostIds, decideSshHostEntry, type SignedSshHostEntry } from './ssh-entry.ts'
import { readRememberedSshHosts, writeRememberedSshHosts } from './ssh-entry-state.ts'

export type ListedSshHost = StoredSshHost & { status: 'accepted' | 'refused'; reason?: string }

async function readEveryHost(
  client: Pick<RecordApiClient, 'listSshHosts'>,
): Promise<StoredSshHost[]> {
  if (!client.listSshHosts) {
    throw new Error('hosted record does not support SSH host listing; update the record service')
  }
  const hosts: StoredSshHost[] = []
  const cursors = new Set<string>()
  let cursor: string | undefined
  do {
    const page = await client.listSshHosts(cursor)
    if (cursor && page.hosts.length === 0) {
      throw new Error(`hosted record omitted SSH host page after cursor ${cursor}`)
    }
    hosts.push(...page.hosts)
    cursor = page.nextCursor ?? undefined
    if (cursor && cursors.has(cursor))
      throw new Error(`hosted record repeated SSH host cursor ${cursor}`)
    if (cursor) cursors.add(cursor)
  } while (cursor)
  return hosts
}

const signedEntry = (host: StoredSshHost): SignedSshHostEntry => ({
  ...host,
  signature: new Uint8Array(Buffer.from(host.signature, 'base64url')),
})

export async function listAcceptedSshHosts(
  client: Pick<RecordApiClient, 'listSshHosts' | 'whoami'> = recordApiClient(),
  env: Record<string, string | undefined> = process.env,
  trustClient: Pick<ConfigClient, 'readTrustLog'> = hostedConfigClient(env),
): Promise<ListedSshHost[]> {
  const identity = await client.whoami()
  if (!identity.personalSpaceId) {
    throw new RefusalError(
      refusal('ssh.list.personal-space-missing', 'record session has no personal space', {
        kind: 'command',
        argv: [PLATFORM_SLUG, 'record', 'sign-in'],
      }),
    )
  }
  const [hosts, trust] = await Promise.all([
    readEveryHost(client),
    verifiedTrustLogForSpace(trustClient, identity.personalSpaceId, env),
  ])
  if (!trust.state) {
    throw new RefusalError(
      refusal('ssh.list.trust-log-unverified', 'personal space has no verified trust log', {
        kind: 'edit',
        text: `anchor the personal space trust log, then retry ${PLATFORM_SLUG} ssh list`,
      }),
    )
  }
  const collisions = collidingSshHostIds(hosts)
  const remembered = readRememberedSshHosts(env)
  let changed = false
  const listed = hosts.map((host): ListedSshHost => {
    const decision = decideSshHostEntry({
      entry: signedEntry(host),
      trustState: trust.state,
      remembered: remembered[host.id],
      colliding: collisions.has(host.id),
    })
    if (!decision.accepted) return { ...host, status: 'refused', reason: decision.reason }
    if (
      remembered[host.id]?.signedAt !== decision.remembered.signedAt ||
      remembered[host.id]?.contentHash !== decision.remembered.contentHash
    ) {
      remembered[host.id] = decision.remembered
      changed = true
    }
    return { ...host, status: 'accepted' }
  })
  if (changed) writeRememberedSshHosts(remembered, env)
  return listed
}

export function formatSshHostList(hosts: readonly ListedSshHost[], json: boolean): string {
  if (json) return JSON.stringify({ hosts }, null, 2)
  return hosts
    .map((host) => {
      if (host.status === 'refused') return `${host.name}\trefused: ${host.reason}`
      const addresses = host.addresses.length
        ? host.addresses
            .map(({ network, host: value, port }) => `${network}=${value}:${port}`)
            .join(',')
        : 'no address'
      const users = host.logins.map(({ user }) => user).join(',')
      return `${host.name}\t${addresses}\t${users}\t${host.hostKey}`
    })
    .join('\n')
}

export async function sshListCommand(input: {
  json: boolean
  log(value: string): void
  setExitCode(value: number): void
}): Promise<void> {
  const hosts = await listAcceptedSshHosts()
  input.log(formatSshHostList(hosts, input.json))
  if (hosts.some(({ status }) => status === 'refused')) input.setExitCode(1)
}
