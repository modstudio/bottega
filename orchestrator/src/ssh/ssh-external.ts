// concern: external SSH login write entry point
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type {
  SerializedSshHostEntry,
  SshLogin,
  UnsignedSshHostEntry,
} from '../../../shared/ssh-host-entry.ts'
import { machineId } from '../record/machine-identity.ts'
import { shortNameRefusal } from '../record/machine-name.ts'
import { type RecordApiClient, recordApiClient } from '../record/record-api-client.ts'
import { parseDeclaredSshAddresses } from './network-provider-policy.ts'
import {
  allowedMachines,
  externalDestination,
  externalKeyBody,
  requireAddress,
  requireAllowedOperator,
  selectsUnmanagedKey,
} from './ssh-external-policy.ts'
import { entryFields, externalRecord } from './ssh-external-record.ts'
import { noteExternalKeyBlock } from './ssh-external-refresh.ts'
import { transactKeyBlock } from './ssh-key-transaction.ts'
import { openKeySession, probeKeyLogin, verifyWriteLogin } from './ssh-key-transport.ts'
import { listAcceptedSshHosts } from './ssh-list.ts'
import { allowed, planSshBlock } from './ssh-render.ts'
import { confirmSshHostKey } from './ssh-server-host-key.ts'

type Request = {
  verb: 'add' | 'set' | 'remove'
  destination: string
  machines?: string
  address?: string[]
  default?: boolean
  hostKey?: string
  via?: string
  forget?: boolean
  log(line: string): void
}
type Context = {
  request: Request
  hosts: SerializedSshHostEntry[]
  own: SerializedSshHostEntry | undefined
  authority: Awaited<ReturnType<typeof externalRecord>>
  existing?: SerializedSshHostEntry
}

function operatorHost(ctx: Context): SerializedSshHostEntry {
  if (!ctx.own)
    throw new Error(`this machine has no accepted SSH entry; run ${PLATFORM_SLUG} machine update`)
  return ctx.own
}

async function newServer(
  ctx: Context,
  client: RecordApiClient,
  name: string,
): Promise<UnsignedSshHostEntry> {
  if (!shortNameRefusal(name)) {
    const resolved = await client.resolveMachineName?.(name)
    if (!resolved)
      throw new Error('hosted record cannot resolve machine names; update the record service')
    if (resolved.status === 'found')
      throw new Error(
        `${name} belongs to machine ${resolved.shortName}; publish its SSH entry and use its current short name`,
      )
    if (resolved.status !== 'unknown') throw new Error(resolved.reason)
  }
  if (!ctx.request.address?.length || !ctx.request.machines)
    throw new Error('a new server needs --address and --machines')
  const addresses = parseDeclaredSshAddresses(ctx.request.address.join(','))
  return {
    id: Bun.randomUUIDv7(),
    spaceId: ctx.authority.spaceId,
    name,
    addresses,
    machineId: null,
    sshPublicKey: null,
    hostKey: '',
    logins: [],
    tunnelPublicKeys: [],
    wakeProvider: null,
    signer: '',
    signedAt: 0,
  }
}

function nextLogin(ctx: Context, host: UnsignedSshHostEntry, user: string): SshLogin {
  const previous = host.logins.find((login) => login.user === user)
  const { verb, machines } = ctx.request
  if (previous && previous.kind !== 'external')
    throw new Error(`${user} is the managed machine login`)
  if (!previous && verb === 'set')
    throw new Error(`no external login ${user}; use ${PLATFORM_SLUG} ssh add`)
  const selection = allowedMachines(machines, ctx.hosts)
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
  return {
    user,
    kind: 'external',
    approval: 'none',
    allowedMachineIds: selection ?? previous?.allowedMachineIds ?? 'all',
    default: Boolean(ctx.request.default || previous?.default || !host.logins.length),
  }
}

function validateMutation(ctx: Context, name: string) {
  const { request, existing } = ctx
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
    !request.default
  )
    throw new Error('set requires --address, --machines, or --default')
}

async function addOrSet(ctx: Context, client: RecordApiClient, name: string, user: string) {
  const { request, existing } = ctx
  validateMutation(ctx, name)
  const own = operatorHost(ctx)
  const host = existing ? entryFields(existing) : await newServer(ctx, client, name)
  if (existing && request.address)
    host.addresses = parseDeclaredSshAddresses(request.address.join(','))
  const login = nextLogin(ctx, host, user)
  requireAllowedOperator(ctx.hosts, host, login, own.machineId!)
  const logins = host.logins.map((current) =>
    current.user === user ? login : request.default ? { ...current, default: false } : current,
  )
  if (!logins.includes(login)) logins.push(login)
  const address = requireAddress(host, own)
  if (!existing) host.hostKey = await confirmSshHostKey(address, request.hostKey, request.log)
  const target = { address, user, hostKey: host.hostKey }
  const record = ctx.authority.prepare(existing, { ...host, logins })
  const body = externalKeyBody(ctx.hosts, host, login)
  await transactKeyBlock({
    open: () => openKeySession(target, request.via),
    body,
    async verify() {
      if ((await probeKeyLogin(target)) !== 'accepted')
        throw new Error('fresh login with the machine key was refused')
    },
    record,
    retry: `${PLATFORM_SLUG} ssh ${request.verb} ${request.destination}`,
  })
  rememberBlock(request, host.id, user, body)
  request.log(`SSH login ${user}@${name} ${request.verb === 'add' ? 'added' : 'updated'}`)
}

function rememberBlock(request: Request, id: string, user: string, body: string | null) {
  try {
    noteExternalKeyBlock(id, user, body)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    request.log(
      `Could not remember the applied SSH block locally: ${reason.replace(/[\r\n]+/g, ' ')}`,
    )
  }
}

function removalLogins(host: SerializedSshHostEntry, user: string | undefined, via?: string) {
  if (!user && host.machineId) throw new Error(`name an external login as user@${host.name}`)
  const logins = host.logins.filter((login) => !user || login.user === user)
  if (!logins.length || logins.some((login) => login.kind !== 'external'))
    throw new Error('only an existing external SSH login can be removed')
  if (via && logins.length > 1)
    throw new Error(`use ${PLATFORM_SLUG} ssh remove <user>@${host.name} with --via`)
  return logins
}

async function removeLogin(ctx: Context, host: SerializedSshHostEntry, login: SshLogin) {
  const { request } = ctx
  const logins = host.logins.filter(({ user }) => user !== login.user)
  const defaultUser = login.default ? logins[0]?.user : undefined
  const next = logins.length
    ? {
        ...entryFields(host),
        logins: logins.map((value) =>
          value.user === defaultUser ? { ...value, default: true } : value,
        ),
      }
    : null
  const record = ctx.authority.prepare(host, next)
  const destination = `${login.user}@${host.name}`
  if (request.forget) {
    if ((await record()) !== 'written')
      throw new Error(
        `cannot verify record removal; retry ${PLATFORM_SLUG} ssh remove ${destination} --forget`,
      )
    const machines = ctx.hosts
      .filter(
        (entry) =>
          entry.machineId && entry.machineId !== host.machineId && allowed(login, entry.machineId),
      )
      .map(({ name }) => name)
    request.log(
      `Left the managed keys on ${destination} in place (entry allows ${machines.join(', ') || 'no machines'})`,
    )
  } else {
    const own = operatorHost(ctx)
    const target = { address: requireAddress(host, own), user: login.user, hostKey: host.hostKey }
    await transactKeyBlock({
      async open() {
        try {
          return await openKeySession(target, request.via)
        } catch (error) {
          throw withForgetRemedy(error)
        }
      },
      body: null,
      async verify(actual) {
        if (planSshBlock(actual, 'authorized_keys', null, 'bottom') !== actual)
          throw new Error('managed SSH block still present')
        if (
          (await probeKeyLogin(target)) === 'accepted' &&
          !selectsUnmanagedKey(actual, own.sshPublicKey!)
        )
          throw new Error('machine key still works without a matching unmanaged line')
      },
      record,
      retry: `${PLATFORM_SLUG} ssh remove ${destination} --forget`,
    })
  }
  rememberBlock(request, host.id, login.user, null)
  request.log(
    next
      ? `Removed SSH login ${destination}`
      : `Removed SSH server ${host.name} with its last login`,
  )
  if (defaultUser) request.log(`Default SSH login on ${host.name} is now ${defaultUser}`)
}

function withForgetRemedy(error: unknown) {
  const reason = error instanceof Error ? error.message : String(error)
  return new Error(`${reason}; use --forget to drop only the record`)
}

async function remove(ctx: Context, name: string, user?: string) {
  const { existing, request } = ctx
  if (!existing) throw new Error(`unknown SSH host ${name}`)
  const logins = removalLogins(existing, user, request.via)
  if (!user && !request.forget) {
    try {
      const address = requireAddress(existing, operatorHost(ctx))
      for (const login of logins)
        await verifyWriteLogin(
          { address, user: login.user, hostKey: existing.hostKey },
          request.via,
        )
    } catch (error) {
      throw withForgetRemedy(error)
    }
  }
  let host = existing
  for (const [index, login] of logins.entries()) {
    await removeLogin(ctx, host, host.logins.find((item) => item.user === login.user)!)
    if (index === logins.length - 1) break
    const refreshed = (await listAcceptedSshHosts()).find((entry) => entry.id === host.id)
    if (
      refreshed?.status !== 'accepted' ||
      !refreshed.logins.some((item) => item.user === logins[index + 1]!.user)
    )
      throw new Error(`SSH host ${name} changed during removal; inspect ssh list and retry`)
    const { status: _status, ...entry } = refreshed
    host = entry
  }
}

export async function editExternalSsh(request: Request): Promise<void> {
  const { name, user } = externalDestination(request.destination, request.verb !== 'remove')
  const client = recordApiClient()
  const [listed, authority] = await Promise.all([
    listAcceptedSshHosts(client),
    externalRecord(client),
  ])
  const hosts = listed.map((host) => {
    if (host.status === 'refused') throw new Error(`SSH host ${host.name} refused: ${host.reason}`)
    const { status: _status, ...entry } = host
    return entry
  })
  const existing = hosts.find((host) => host.name === name)
  const operatorId = request.forget ? null : machineId()
  const own = hosts.find((host) => operatorId && host.machineId === operatorId)
  const ctx = { request, hosts, own, authority, existing }
  if (request.verb === 'remove') return remove(ctx, name, user)
  return addOrSet(ctx, client, name, user!)
}
