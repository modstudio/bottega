// concern: SSH host listing service
/** Reads every page and verified trust state before presenting accepted signed entries. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { ConfigClient } from '../../../shared/config-client.ts'
import { refusal } from '../../../shared/refusal.ts'
import {
  deserializeSshHostEntry,
  type SerializedSshHostEntry,
  serializedSshHostEntrySchema,
} from '../../../shared/ssh-host-entry.ts'
import type { TrustState } from '../../../shared/trust-log.ts'
import { verifiedTrustLogForSpace } from '../../../shared/trust-log-keys.ts'
import { hostedConfigClient } from '../config/hosted-config-call-outcome.ts'
import { type RecordApiClient, recordApiClient } from '../record/record-api-client.ts'
import { RefusalError } from '../refusal-error.ts'
import { formatDeclaredSshAddress } from './network-provider-policy.ts'
import {
  collidingSshHostIds,
  decideSshHostEntry,
  type RememberedSshHost,
  type SshEntryDecision,
} from './ssh-entry.ts'
import { readRememberedSshHosts, writeRememberedSshHosts } from './ssh-entry-state.ts'

export type ParsedRefusedSshHost = SerializedSshHostEntry & {
  status: 'refused'
  reason: Extract<SshEntryDecision, { accepted: false }>['reason']
}

type InvalidSshHost = {
  id: string
  name: string
  machineId: string | null
  status: 'refused'
  reason: 'invalid-entry'
}

export type ListedSshHost =
  | (SerializedSshHostEntry & { status: 'accepted'; reason?: never })
  | ParsedRefusedSshHost
  | InvalidSshHost

export function sshHostRefusal(entry: ParsedRefusedSshHost | InvalidSshHost): string {
  const prefix = `SSH host ${entry.name} refused: ${entry.reason}`
  if (entry.reason === 'invalid-entry') return `${prefix}; run ${PLATFORM_SLUG} ssh list`
  if (entry.machineId) return `${prefix}; run ${PLATFORM_SLUG} machine update on ${entry.name}`
  return `${prefix}; run ${PLATFORM_SLUG} ssh remove ${entry.name} --forget`
}

export function acceptedEntries(
  entries: readonly ListedSshHost[],
  { skipRefused = false } = {},
): SerializedSshHostEntry[] {
  const accepted: SerializedSshHostEntry[] = []
  for (const entry of entries) {
    if (entry.status === 'refused') {
      if (skipRefused) continue
      throw new Error(sshHostRefusal(entry))
    }
    const { status: _status, ...host } = entry
    accepted.push(host)
  }
  return accepted
}

export function refreshableSshEntries(entries: readonly ListedSshHost[]): SerializedSshHostEntry[] {
  return acceptedEntries(entries.filter((entry) => entry.reason !== 'signer-revoked'))
}

export type SshListPorts = {
  trustState(spaceId: string): Promise<TrustState | null>
  readState(): Record<string, RememberedSshHost>
  writeState(entries: Record<string, RememberedSshHost>): void
}

export async function readEverySshHost(
  client: Pick<RecordApiClient, 'listSshHosts'>,
): Promise<SerializedSshHostEntry[]> {
  if (!client.listSshHosts) {
    throw new Error('hosted record does not support SSH host listing; update the record service')
  }
  const hosts: SerializedSshHostEntry[] = []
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

export async function listAcceptedSshHosts(
  client: Pick<RecordApiClient, 'listSshHosts' | 'whoami'> = recordApiClient(),
  env: Record<string, string | undefined> = process.env,
  trustClient: Pick<ConfigClient, 'readTrustLog'> = hostedConfigClient(env),
  ports: SshListPorts = {
    trustState: async (spaceId) =>
      (await verifiedTrustLogForSpace(trustClient, spaceId, env)).state,
    readState: () => readRememberedSshHosts(env),
    writeState: (entries) => writeRememberedSshHosts(entries, env),
  },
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
  const [hosts, trustState] = await Promise.all([
    readEverySshHost(client),
    ports.trustState(identity.personalSpaceId),
  ])
  if (!trustState) {
    throw new RefusalError(
      refusal('ssh.list.trust-log-unverified', 'personal space has no verified trust log', {
        kind: 'edit',
        text: `anchor the personal space trust log, then retry ${PLATFORM_SLUG} ssh list`,
      }),
    )
  }
  const collisionInputs = hosts.flatMap((host) =>
    typeof host.id === 'string' &&
    typeof host.name === 'string' &&
    !trustState.revoked.has(host.signer)
      ? [{ id: host.id, name: host.name, machineId: host.machineId }]
      : [],
  )
  const collisions = collidingSshHostIds(collisionInputs)
  const remembered = ports.readState()
  let changed = false
  const listed = hosts.map((host): ListedSshHost => {
    const parsed = serializedSshHostEntrySchema.safeParse(host)
    if (!parsed.success) {
      const id = typeof host.id === 'string' ? host.id : 'unknown'
      const machineId = typeof host.machineId === 'string' ? host.machineId : null
      const name = typeof host.name === 'string' && host.name ? host.name : (machineId ?? id)
      return { id, machineId, name, status: 'refused', reason: 'invalid-entry' }
    }
    host = parsed.data
    const decision = decideSshHostEntry({
      entry: deserializeSshHostEntry(host),
      trustState,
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
  if (changed) ports.writeState(remembered)
  return listed
}

export function formatSshHostList(hosts: readonly ListedSshHost[], json: boolean): string {
  if (json) return JSON.stringify({ hosts }, null, 2)
  if (hosts.length === 0) return 'no SSH hosts published'
  return hosts
    .map((host) => {
      if (host.status === 'refused') return `${host.name}\trefused: ${host.reason}`
      const addresses = host.addresses.length
        ? host.addresses.map(formatDeclaredSshAddress).join(',')
        : 'no address'
      const users = host.logins
        .map(({ user, approval }) => (approval === 'ask' ? `${user} (ask)` : user))
        .join(',')
      return `${host.name}\t${addresses}\t${users}\t${host.hostKey}`
    })
    .join('\n')
}

export async function sshListCommand(
  input: {
    json: boolean
    log(value: string): void
    setExitCode(value: number): void
  },
  list: () => Promise<ListedSshHost[]> = listAcceptedSshHosts,
): Promise<void> {
  const hosts = await list()
  input.log(formatSshHostList(hosts, input.json))
  if (hosts.some(({ status }) => status === 'refused')) input.setExitCode(1)
}
