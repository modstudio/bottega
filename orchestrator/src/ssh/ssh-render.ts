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
import { SSH_WAKE_END, SSH_WAKE_START } from '../setup/ssh-wake.ts'
import { machineSshKey, managedSshFiles } from './ssh-file-layout.ts'
import type { ListedSshHost } from './ssh-list.ts'
import { hostsHeader, metadataLine, type OpenHost } from './ssh-open-policy.ts'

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

function wakeMatch(peer: SerializedSshHostEntry, platformBin: string): string | null {
  if (!peer.machineId || !peer.wakeProvider) return null
  requireSshPath(platformBin, 'wake binary')
  const bin = /^[a-zA-Z0-9_./-]+$/.test(platformBin) ? platformBin : shellQuote(platformBin)
  return `Match originalhost ${peer.name} exec "${bin} machine wake ${peer.machineId} --quiet"`
}

function legacyWakeHosts(config: string): Set<string> {
  const lines = config.split(/\r?\n/)
  const start = lines.indexOf(SSH_WAKE_START)
  const end = lines.indexOf(SSH_WAKE_END, start + 1)
  if (start === -1 || end === -1) return new Set()
  return new Set(
    lines.slice(start + 1, end).flatMap((line) => {
      const alias = line.match(/^Match originalhost (\S+) exec /)?.[1]
      return alias ? [alias] : []
    }),
  )
}

function renderPeers(
  peers: readonly SerializedSshHostEntry[],
  machineId: string,
  networks: ReadonlySet<string>,
  platformBin: string,
) {
  const hosts: OpenHost[] = []
  const stanzas: { name: string; host: string; wake: string | null }[] = []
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
    stanzas.push({ name: peer.name, host: stanza(host, address, alias), wake: wakeMatch(peer, platformBin) })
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
  platformBin: string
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
  const rendered = renderPeers(peers, input.machineId, networks, input.platformBin)
  const incoming = peers
    .filter(({ machineId }) => machineId && allowed(ownLogin, machineId))
    .map((host) => authorizedKey(host, networks))
  const unmanagedConfig = planSshBlock(input.config.text, input.config.path, null, 'top')
  const manual = literalHostNames(unmanagedConfig)
  const legacy = legacyWakeHosts(unmanagedConfig)
  const collisions = rendered.hosts.map(({ name }) => name).filter((name) => manual.has(name))
  const configBody = renderConfigBody(input.includePath, rendered.stanzas, manual, legacy)
  return {
    hosts: [
      hostsHeader,
      metadataLine(own.name, rendered.hosts),
      ...rendered.stanzas.flatMap(({ host, wake }) => wake ? [wake, host] : [host]),
      '',
    ].join('\n'),
    known: rendered.keys.length ? `${rendered.keys.join('\n')}\n` : '',
    config: planSshBlock(input.config.text, input.config.path, configBody, 'top'),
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

function renderConfigBody(
  path: string,
  stanzas: ReturnType<typeof renderPeers>['stanzas'],
  manual: ReadonlySet<string>,
  legacy: ReadonlySet<string>,
): string {
  const excluded: string[] = []
  const local: string[] = []
  for (const { name, host, wake } of stanzas) {
    if (manual.has(name)) {
      excluded.push(name)
      if (wake && !legacy.has(name)) local.push(wake, 'Match all')
    } else if (wake && legacy.has(name)) {
      excluded.push(name)
      local.push(host, 'Match all')
    }
  }
  return Buffer.from([...local, includeBlock(path, excluded)].join('\n')).toString('latin1')
}
