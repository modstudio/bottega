// concern: SSH configuration policy and rendering
/** Maps accepted signed host entries and handwritten configuration to managed text. */

import { isIP } from 'node:net'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  type SerializedSshHostEntry,
  SSH_HOST_TOKEN_PATTERN,
  type SshLogin,
} from '../../../shared/ssh-host-entry.ts'
import { managedTextBlockPlan } from '../recipe/env-file.ts'
import { machineSshKey, managedSshFiles } from './ssh-file-layout.ts'
import type { ListedSshHost } from './ssh-list.ts'
import { hostsHeader, metadataLine, type OpenHost } from './ssh-open-policy.ts'

const opening = `# >>> ${PLATFORM_SLUG} ssh`
const closing = `# <<< ${PLATFORM_SLUG} ssh`

function block(
  base: string,
  path: string,
  body: string | null,
  placement: 'top' | 'bottom',
): string {
  const result = managedTextBlockPlan(base, opening, closing, body, placement)
  if (!result.ok) throw new Error(`${path}: ${result.reason}`)
  return result.text
}

export function planSshBlock(
  base: string,
  path: string,
  body: string,
  placement: 'top' | 'bottom',
) {
  return block(base, path, body, placement)
}

function allowed(login: SshLogin, id: string) {
  return login.allowedMachineIds === 'all' || login.allowedMachineIds.includes(id)
}

function orderedLogins(logins: readonly SshLogin[]): SshLogin[] {
  return [...logins.filter((login) => login.default), ...logins.filter((login) => !login.default)]
}

function addressFor(host: SerializedSshHostEntry, networks: ReadonlySet<string>) {
  return (
    host.addresses.find(({ network }) => network !== 'public' && networks.has(network)) ??
    host.addresses.find(({ network }) => network === 'public')
  )
}

function authorizedKey(host: SerializedSshHostEntry, networks: ReadonlySet<string>) {
  const ips = host.addresses
    .filter(({ network, host }) => (network === 'public' || networks.has(network)) && isIP(host))
    .map(({ host }) => host)
  const key = host.sshPublicKey
  return ips.length ? `from="${[...new Set(ips)].join(',')}" ${key}` : key
}

function stanza(host: OpenHost, address: { host: string; port: number }, alias: string) {
  return [
    `Host ${host.name}`,
    `  HostName ${address.host}`,
    `  Port ${address.port}`,
    `  User ${host.logins[0]?.user}`,
    `  IdentityFile ~/.ssh/${machineSshKey}`,
    '  IdentitiesOnly yes',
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

function literalHostNames(text: string): Set<string> {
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
  if (/[\r\n"\\*?[\]{}%$]/.test(path))
    throw new Error('SSH Include path contains unsupported characters')
  const include = `Include "${path}"`
  return [
    ...(collisions.length
      ? [`Match !originalhost ${collisions.join(',')}`, `  ${include}`]
      : [include]),
    'Match all',
  ].join('\n')
}

function renderPeers(
  peers: readonly SerializedSshHostEntry[],
  machineId: string,
  networks: ReadonlySet<string>,
) {
  const hosts: OpenHost[] = []
  const stanzas: string[] = []
  const keys: string[] = []
  const omitted: string[] = []
  for (const peer of peers) {
    const chosen = orderedLogins(peer.logins.filter((login) => allowed(login, machineId)))
    const logins = [...new Set(chosen.map(({ user }) => user))].map((user) => {
      const login = chosen.find((login) => login.user === user)!
      return { user, kind: login.kind }
    })
    if (!logins.length) continue
    const address = addressFor(peer, networks)
    if (!address) {
      omitted.push(`${peer.name}: no shared network or public address`)
      continue
    }
    const host = { name: peer.name, logins }
    const alias = `${PLATFORM_SLUG}-${peer.id}`
    hosts.push(host)
    stanzas.push(stanza(host, address, alias))
    keys.push(`${alias} ${peer.hostKey}`)
  }
  return { hosts, stanzas, keys, omitted }
}

function acceptedEntries(entries: readonly ListedSshHost[]) {
  if (!entries.length) throw new Error('the record has no SSH host entries')
  return entries.map((entry) => {
    if (entry.status === 'refused')
      throw new Error(`SSH host ${entry.name} refused: ${entry.reason}`)
    return entry
  })
}

export function renderSshFiles(input: {
  entries: readonly ListedSshHost[]
  machineId: string
  user: string
  includePath: string
  config: { path: string; text: string }
  authorized: { path: string; text: string }
}) {
  const entries = acceptedEntries(input.entries)
  const own = entries.find(({ machineId }) => machineId === input.machineId)
  if (!own) throw new Error('this machine has no accepted SSH host entry')
  const ownLogin = orderedLogins(own.logins).find(
    ({ user, kind }) => user === input.user && kind === PLATFORM_SLUG,
  )
  if (!ownLogin)
    throw new Error(`this machine has no ${PLATFORM_SLUG} SSH login for user ${input.user}`)
  const peers = entries.filter(({ machineId }) => machineId !== input.machineId)
  const networks = new Set(own.addresses.map(({ network }) => network))
  const rendered = renderPeers(peers, input.machineId, networks)
  const incoming = peers
    .filter(({ machineId }) => machineId && allowed(ownLogin, machineId))
    .map((host) => authorizedKey(host, networks))
  const manual = literalHostNames(block(input.config.text, input.config.path, null, 'top'))
  const collisions = rendered.hosts.map(({ name }) => name).filter((name) => manual.has(name))
  const include = Buffer.from(includeBlock(input.includePath, collisions)).toString('latin1')
  return {
    hosts: [hostsHeader, metadataLine(own.name, rendered.hosts), ...rendered.stanzas, ''].join(
      '\n',
    ),
    known: rendered.keys.length ? `${rendered.keys.join('\n')}\n` : '',
    config: planSshBlock(input.config.text, input.config.path, include, 'top'),
    authorized: planSshBlock(
      input.authorized.text,
      input.authorized.path,
      incoming.join('\n'),
      'bottom',
    ),
    collisions,
    omitted: rendered.omitted,
  }
}
