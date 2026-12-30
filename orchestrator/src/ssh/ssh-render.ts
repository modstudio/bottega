// concern: SSH configuration policy and rendering
/** Maps accepted signed host entries and handwritten configuration to managed text. */

import { isIP } from 'node:net'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { shellQuote } from '../../../shared/shell-quote.ts'
import {
  type SerializedSshHostEntry,
  SSH_HOST_TOKEN_PATTERN,
  type SshLogin,
} from '../../../shared/ssh-host-entry.ts'
import { managedTextBlockPlan } from '../recipe/env-file.ts'
import { tunnelForwardingKey } from '../setup/ssh-tunnels-policy.ts'
import { machineSshKey, managedSshFiles } from './ssh-file-layout.ts'
import { type ListedSshHost, refreshableSshEntries } from './ssh-list.ts'
import {
  hostsHeader,
  metadataLine,
  type OpenHost,
  sshApprovalArgv,
  sshWakeArgv,
  sshWakeCommandCondition,
} from './ssh-open-policy.ts'

const opening = `# >>> ${PLATFORM_SLUG} ssh`
const closing = `# <<< ${PLATFORM_SLUG} ssh`

/** Plan one managed block; a null body removes it. */
export function planSshBlock(
  base: string,
  path: string,
  body: string | null,
  placement: 'top' | 'bottom',
): string {
  const result = managedTextBlockPlan(base, opening, closing, body, placement)
  if (!result.ok) throw new Error(`${path}: ${result.reason}`)
  return result.text
}

export function allowed(login: SshLogin, id: string) {
  return login.allowedMachineIds === 'all' || login.allowedMachineIds.includes(id)
}

export function allowedMachineHosts(
  hosts: readonly SerializedSshHostEntry[],
  login: SshLogin,
  hostMachineId: string | null,
) {
  return hosts.filter(
    ({ machineId }) => machineId && machineId !== hostMachineId && allowed(login, machineId),
  )
}

export function orderedLogins(logins: readonly SshLogin[]): SshLogin[] {
  return [...logins.filter((login) => login.default), ...logins.filter((login) => !login.default)]
}

export function addressFor(
  host: Pick<SerializedSshHostEntry, 'addresses'>,
  networks: ReadonlySet<string>,
) {
  return (
    host.addresses.find(({ network }) => network !== 'public' && networks.has(network)) ??
    host.addresses.find(({ network }) => network === 'public')
  )
}

function authorizedFrom(host: SerializedSshHostEntry, networks: ReadonlySet<string>): string {
  const ips = host.addresses
    .filter(({ network, host }) => (network === 'public' || networks.has(network)) && isIP(host))
    .map(({ host }) => host)
  return ips.length ? `from="${[...new Set(ips)].join(',')}"` : ''
}

export function authorizedKey(host: SerializedSshHostEntry, networks: ReadonlySet<string>) {
  const from = authorizedFrom(host, networks)
  const key = host.sshPublicKey
  if (!key) throw new Error(`SSH machine ${host.name} has no public key`)
  return from ? `${from} ${key}` : key
}

function tunnelKeyLines(
  incoming: readonly SerializedSshHostEntry[],
  names: readonly string[],
  networks: ReadonlySet<string>,
) {
  return incoming.flatMap((host) => [
    authorizedKey(host, networks),
    ...host.tunnelPublicKeys.map((key) =>
      tunnelForwardingKey(key, ['127.0.0.1', ...names], authorizedFrom(host, networks)),
    ),
  ])
}

export function tunnelLoopbackNote(names: readonly string[], hostsText: string): string | null {
  const existing = new Set(
    hostsText.split('\n').flatMap((line) => {
      const [ip, ...labels] = line.split('#', 1)[0]!.trim().split(/\s+/)
      return ip === '127.0.0.1' ? labels.map((label) => label.toLowerCase()) : []
    }),
  )
  const missing = names.filter((name) => !existing.has(name.toLowerCase()))
  return missing.length
    ? `SSH tunnel loopback names are missing from /etc/hosts. Run: printf '%s\\n' ${shellQuote(`127.0.0.1 ${missing.join(' ')}`)} | sudo tee -a /etc/hosts`
    : null
}

function stanza(host: OpenHost, address: { host: string; port: number }, alias: string) {
  return [
    `Host ${host.name}`,
    `  HostName ${address.host}`,
    `  Port ${address.port}`,
    `  User ${host.logins[0]?.user}`,
    `  IdentityFile ~/.ssh/${machineSshKey}`,
    '  IdentitiesOnly yes',
    '  CertificateFile none',
    '  BatchMode yes',
    '  ConnectTimeout 10',
    '  IdentityAgent none',
    '  ForwardAgent no',
    `  HostKeyAlias ${alias}`,
    `  UserKnownHostsFile ~/.ssh/${managedSshFiles.knownHosts}`,
    '  GlobalKnownHostsFile /dev/null',
    '  StrictHostKeyChecking yes',
    '  UpdateHostKeys no',
    '  HostKeyAlgorithms ssh-ed25519',
  ].join('\n')
}

export function literalHostNames(text: string): Set<string> {
  const names = new Set<string>()
  for (const line of text.split('\n')) {
    const patterns = line.match(/^\s*Host(?:\s*=\s*|\s+)(.*)$/i)?.[1]
    if (!patterns) continue
    for (const token of patterns.match(/"[^"]*"|[^\s"#]+|#/g) ?? []) {
      if (token === '#') break
      const name = token.replace(/^"|"$/g, '')
      if (SSH_HOST_TOKEN_PATTERN.test(name)) names.add(name)
    }
  }
  return names
}

function includeBlock(path: string, collisions: readonly string[]) {
  requireSshPath(path, 'Include')
  const include = `Include "${path}"`
  return [
    ...(collisions.length
      ? [`Match !originalhost ${collisions.join(',')}`, `  ${include}`]
      : [include]),
    'Match all',
  ].join('\n')
}

function requireSshPath(path: string, use: string): void {
  if (!path || /[\r\n"\\*?[\]{}%$]/.test(path))
    throw new Error(`SSH ${use} path contains unsupported characters`)
}

function quotedSshBinary(path: string, use: string): string {
  requireSshPath(path, use)
  return /^[a-zA-Z0-9_./-]+$/.test(path) ? path : shellQuote(path)
}

function wakeMatch(host: OpenHost, platformBin: string, commandMatch: boolean): string | null {
  if (!host.wakeMachineId) return null
  const bin = quotedSshBinary(platformBin, 'wake binary')
  const command = commandMatch ? ` ${sshWakeCommandCondition}` : ''
  return `Match originalhost ${host.name}${command} exec "${sshWakeArgv(bin, host.wakeMachineId).join(' ')}"`
}

export function approvalMatches(host: OpenHost, platformBin: string): string[] {
  const ask = host.logins.filter((login) => login.approval === 'ask')
  if (!ask.length) return []
  const bin = quotedSshBinary(platformBin, 'approval binary')
  return ask.flatMap(({ user }) => [
    `Match originalhost ${host.name} user ${user} !exec "${sshApprovalArgv(bin, `${user}@${host.name}`).join(' ')} || exit $?"`,
    `  ProxyCommand /bin/sh -c 'echo "SSH connection blocked by the approval check" >&2; exit 1'`,
  ])
}

function renderPeers(
  peers: readonly SerializedSshHostEntry[],
  machineId: string,
  networks: ReadonlySet<string>,
  platformBin: string,
) {
  const hosts: OpenHost[] = []
  const stanzas: string[] = []
  const keys: string[] = []
  const omitted: string[] = []
  for (const peer of peers) {
    const chosen = orderedLogins(peer.logins.filter((login) => allowed(login, machineId)))
    const logins = [...new Set(chosen.map(({ user }) => user))].map((user) => {
      const login = chosen.find((login) => login.user === user)!
      return {
        user,
        kind: login.kind,
        ...(login.approval === 'ask' ? { approval: login.approval } : {}),
      }
    })
    if (!logins.length) continue
    const address = addressFor(peer, networks)
    if (!address) {
      omitted.push(`${peer.name}: no shared network or public address`)
      continue
    }
    const host = {
      name: peer.name,
      logins,
      wakeMachineId: peer.wakeProvider ? (peer.machineId ?? undefined) : undefined,
    }
    const alias = `${PLATFORM_SLUG}-${peer.id}`
    hosts.push(host)
    stanzas.push(stanza(host, address, alias), ...approvalMatches(host, platformBin))
    keys.push(`${alias} ${peer.hostKey}`)
  }
  return { hosts, stanzas, keys, omitted }
}

export function renderSshFiles(input: {
  entries: readonly ListedSshHost[]
  machineId: string
  user: string
  includePath: string
  platformBin: string
  commandMatch: boolean
  tunnelSubdomains?: readonly string[]
  config: { path: string; text: string }
  authorized: { path: string; text: string }
}) {
  if (!input.entries.length) throw new Error('the record has no SSH host entries')
  const entries = refreshableSshEntries(input.entries)
  const own = entries.find(({ machineId }) => machineId === input.machineId)
  if (!own) throw new Error('this machine has no accepted SSH host entry')
  const ownLogin = orderedLogins(own.logins).find(
    ({ user, kind }) => user === input.user && kind === PLATFORM_SLUG,
  )
  if (!ownLogin)
    throw new Error(`this machine has no ${PLATFORM_SLUG} SSH login for user ${input.user}`)
  const peers = entries.filter(({ machineId }) => machineId !== input.machineId)
  const managementAskLogins = entries.flatMap(({ name, logins }) =>
    logins
      .filter(({ kind, approval }) => kind === 'external' && approval === 'ask')
      .map(({ user }) => `${user}@${name}`),
  )
  const networks = new Set(own.addresses.map(({ network }) => network))
  const rendered = renderPeers(peers, input.machineId, networks, input.platformBin)
  const incoming = allowedMachineHosts(entries, ownLogin, input.machineId)
  const tunnelNames = incoming.some(({ tunnelPublicKeys }) => tunnelPublicKeys.length)
    ? [own.name, ...(input.tunnelSubdomains ?? []).map((label) => `${label}.${own.name}`)]
    : []
  const unmanagedConfig = planSshBlock(input.config.text, input.config.path, null, 'top')
  const manual = literalHostNames(unmanagedConfig)
  const collisions = rendered.hosts.map(({ name }) => name).filter((name) => manual.has(name))
  const configBody = renderConfigBody(
    input.includePath,
    rendered.hosts,
    collisions,
    input.platformBin,
    input.commandMatch,
  )
  return {
    hosts: [
      hostsHeader,
      metadataLine(
        own.name,
        rendered.hosts,
        managementAskLogins.length ? managementAskLogins : undefined,
      ),
      ...rendered.stanzas,
      '',
    ].join('\n'),
    known: rendered.keys.length ? `${rendered.keys.join('\n')}\n` : '',
    config: planSshBlock(input.config.text, input.config.path, configBody, 'top'),
    authorized: planSshBlock(
      input.authorized.text,
      input.authorized.path,
      tunnelKeyLines(incoming, tunnelNames, networks).join('\n'),
      'bottom',
    ),
    collisions,
    tunnelNames,
    omitted: rendered.omitted,
  }
}

function renderConfigBody(
  path: string,
  hosts: readonly OpenHost[],
  collisions: readonly string[],
  platformBin: string,
  commandMatch: boolean,
): string {
  const hooks = hosts.flatMap((host) => {
    const hook = wakeMatch(host, platformBin, commandMatch)
    return hook ? [hook, 'Match all'] : []
  })
  return Buffer.from([...hooks, includeBlock(path, collisions)].join('\n')).toString('latin1')
}
