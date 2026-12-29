// concern: external SSH login and key-list decisions
import type { SerializedSshHostEntry, SshLogin } from '../../../shared/ssh-host-entry.ts'
import { SSH_HOST_TOKEN_PATTERN } from '../../../shared/ssh-host-entry.ts'
import { addressFor, allowed, authorizedKey } from './ssh-render.ts'

export function externalDestination(value: string, requireUser: boolean) {
  const parts = value.split('@')
  if (
    parts.length > 2 ||
    (requireUser && parts.length !== 2) ||
    parts.some((part) => !SSH_HOST_TOKEN_PATTERN.test(part))
  ) {
    throw new Error(
      `invalid SSH destination ${value}; use ${requireUser ? 'user@name' : '[user@]name'}`,
    )
  }
  return { name: parts.at(-1)!, user: parts.length === 2 ? parts[0] : undefined }
}

export function externalKeyBody(
  hosts: readonly SerializedSshHostEntry[],
  target: Pick<SerializedSshHostEntry, 'machineId' | 'addresses'>,
  login: SshLogin,
): string {
  const networks = new Set(target.addresses.map(({ network }) => network))
  return hosts
    .flatMap((host) =>
      host.machineId && host.machineId !== target.machineId && allowed(login, host.machineId)
        ? [authorizedKey(host, networks)]
        : [],
    )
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

export function requireAllowedOperator(
  hosts: readonly SerializedSshHostEntry[],
  host: Pick<SerializedSshHostEntry, 'machineId'>,
  login: SshLogin,
  machineId: string,
): void {
  if (machineId !== host.machineId && allowed(login, machineId)) return
  const eligible = hosts
    .filter(
      (candidate) =>
        candidate.machineId &&
        candidate.machineId !== host.machineId &&
        allowed(login, candidate.machineId),
    )
    .map(({ name }) => name)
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
