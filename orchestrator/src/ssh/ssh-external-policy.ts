// concern: external SSH login and key-list decisions
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type {
  SerializedSshHostEntry,
  SshLogin,
  UnsignedSshHostEntry,
} from '../../../shared/ssh-host-entry.ts'
import { parseDeclaredSshAddresses } from './network-provider-policy.ts'
import { parseSshDestination } from './ssh-open-policy.ts'
import { addressFor, allowedMachineHosts, authorizedKey } from './ssh-render.ts'

export function externalDestination(value: string, requireUser: boolean) {
  const destination = parseSshDestination(value, { requireUser })
  if (!destination) {
    throw new Error(
      `invalid SSH destination ${value}; use ${requireUser ? 'user@name' : '[user@]name'}`,
    )
  }
  return destination
}

export function externalKeyBody(
  hosts: readonly SerializedSshHostEntry[],
  target: Pick<SerializedSshHostEntry, 'machineId' | 'addresses'>,
  login: SshLogin,
): string {
  const networks = new Set(target.addresses.map(({ network }) => network))
  return allowedMachineHosts(hosts, login, target.machineId)
    .map((host) => authorizedKey(host, networks))
    .join('\n')
}

export function allowedMachines(
  values: string | undefined,
  hosts: readonly SerializedSshHostEntry[],
): SshLogin['allowedMachineIds'] | undefined {
  if (values === undefined || values === 'all') return values
  return [
    ...new Set(
      values.split(',').map((name) => {
        const id = hosts.find((host) => host.name === name)?.machineId
        if (!id) throw new Error(`unknown machine ${name}; choose a machine from ssh list`)
        return id
      }),
    ),
  ]
}

export function formatAllowedMachines(
  selection: SshLogin['allowedMachineIds'],
  names: ReadonlyMap<string, string>,
): { text: string; omitted: number } {
  if (selection === 'all') return { text: 'all', omitted: 0 }
  const selected = selection.flatMap((id) => names.get(id) ?? [])
  const text = selected.join(',')
  // The parser treats bare 'all' as unrestricted and deduplicates comma lists.
  return { text: text === 'all' ? 'all,all' : text, omitted: selection.length - selected.length }
}

export function requireAllowedOperator(
  hosts: readonly SerializedSshHostEntry[],
  host: Pick<SerializedSshHostEntry, 'machineId'>,
  login: SshLogin,
  machineId: string,
): void {
  const machines = allowedMachineHosts(hosts, login, host.machineId)
  if (machines.some((machine) => machine.machineId === machineId)) return
  const eligible = machines.map(({ name }) => name)
  throw new Error(
    `this machine cannot prove the resulting login; ${
      eligible.length
        ? `run the command on an allowed machine (${eligible.join(', ')})`
        : 'choose at least one permitted machine other than the login host'
    }`,
  )
}

export function requireAddress(
  host: Pick<SerializedSshHostEntry, 'addresses' | 'name'>,
  own: SerializedSshHostEntry,
) {
  const address = addressFor(host, new Set(own.addresses.map(({ network }) => network)))
  if (!address) throw new Error(`${host.name} has no shared network or public address`)
  return address
}

export function selectsUnmanagedKey(contents: string, publicKey: string): boolean {
  const expected = publicKey.split(' ').slice(0, 2).join(' ')
  return contents.split('\n').some((line) => {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) return false
    const fields = trimmed.match(/(?:[^\s"\\]|\\.|"(?:[^"\\]|\\.)*")+/g) ?? []
    return [0, 1].some((start) => fields.slice(start, start + 2).join(' ') === expected)
  })
}

type Mutation = {
  verb: 'add' | 'set' | 'remove'
  machines?: string
  approval?: SshLogin['approval']
  address?: string[]
  default?: boolean
  hostKey?: string
}

export function nextLogin(
  request: Mutation,
  hosts: readonly SerializedSshHostEntry[],
  host: Pick<UnsignedSshHostEntry, 'logins' | 'machineId'>,
  user: string,
  name: string,
): SshLogin {
  const previous = host.logins.find((login) => login.user === user)
  const { verb, machines } = request
  if (previous && previous.kind !== 'external')
    throw new Error(`${user} is the managed machine login`)
  if (!previous && verb === 'set')
    throw new Error(`no external login ${user}; use ${PLATFORM_SLUG} ssh add`)
  const selection = allowedMachines(machines, hosts)
  if (!previous && !host.machineId && selection === undefined)
    throw new Error('a new server login needs --machines')

  if (
    previous &&
    verb === 'add' &&
    selection !== undefined &&
    JSON.stringify(selection === 'all' ? selection : [...selection].sort()) !==
      JSON.stringify(
        previous.allowedMachineIds === 'all' ? 'all' : [...previous.allowedMachineIds].sort(),
      )
  )
    throw new Error(
      `the login already exists; use ${PLATFORM_SLUG} ssh set to change --machines, or omit --machines to repair`,
    )
  if (
    previous &&
    verb === 'add' &&
    request.approval !== undefined &&
    request.approval !== previous.approval
  )
    throw new Error(
      `change approval with ${PLATFORM_SLUG} ssh set ${user}@${name} --approval ${request.approval}`,
    )
  return {
    user,
    kind: 'external',
    approval: request.approval ?? previous?.approval ?? 'none',
    allowedMachineIds: selection ?? previous?.allowedMachineIds ?? 'all',
    default: Boolean(request.default || previous?.default || !host.logins.length),
  }
}

export function isApprovalOnlySet(request: Mutation): boolean {
  return (
    request.verb === 'set' &&
    request.approval !== undefined &&
    request.machines === undefined &&
    request.address === undefined &&
    !request.default
  )
}

export function validateMutation(
  request: Mutation,
  name: string,
  existing: Pick<SerializedSshHostEntry, 'machineId'> | undefined,
) {
  if (request.verb === 'set' && !existing)
    throw new Error(`unknown SSH host ${name}; use ${PLATFORM_SLUG} ssh add`)
  if (existing && request.hostKey !== undefined)
    throw new Error('--host-key is for a new server; the existing accepted host key must be used')
  if (existing && request.address && (existing.machineId || request.verb === 'add'))
    throw new Error(
      existing.machineId
        ? 'machine addresses come from machine.ssh.addresses'
        : `use ${PLATFORM_SLUG} ssh set to replace server addresses`,
    )
  if (existing?.machineId && request.default)
    throw new Error('the managed machine login is always the default')
  if (
    request.verb === 'set' &&
    !request.address &&
    request.machines === undefined &&
    !request.default &&
    !isApprovalOnlySet(request)
  )
    throw new Error('set requires --address, --machines, --default, or --approval')
}

export function removalLogins(
  host: Pick<SerializedSshHostEntry, 'name' | 'machineId' | 'logins'>,
  user: string | undefined,
  via?: string,
) {
  if (!user && host.machineId) throw new Error(`name an external login as user@${host.name}`)
  const logins = host.logins.filter((login) => !user || login.user === user)
  if (!logins.length || logins.some((login) => login.kind !== 'external'))
    throw new Error('only an existing external SSH login can be removed')
  if (via && logins.length > 1)
    throw new Error(`use ${PLATFORM_SLUG} ssh remove <user>@${host.name} with --via`)
  return logins
}

export function replacementAddresses(
  current: UnsignedSshHostEntry['addresses'],
  replacement: string[] | undefined,
) {
  return replacement ? parseDeclaredSshAddresses(replacement.join(',')) : current
}

export function updatedLogins(logins: readonly SshLogin[], login: SshLogin, makeDefault?: boolean) {
  const next = logins.map((current) =>
    current.user === login.user ? login : makeDefault ? { ...current, default: false } : current,
  )
  if (!next.includes(login)) next.push(login)
  return next
}

export function loginsAfterRemoval(current: readonly SshLogin[], login: SshLogin) {
  const remaining = current.filter(({ user }) => user !== login.user)
  const defaultUser = login.default ? remaining[0]?.user : undefined
  const logins = remaining.map((value) =>
    value.user === defaultUser ? { ...value, default: true } : value,
  )
  return { logins, defaultUser }
}
