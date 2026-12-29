// concern: external SSH login write entry point
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type {
  SerializedSshHostEntry,
  SshLogin,
  UnsignedSshHostEntry,
} from '../../../shared/ssh-host-entry.ts'
import { resolveStateRoot, type StateEnvironment } from '../../../shared/state-directory.ts'
import { readRememberedTrustLogHead } from '../../../shared/trust-log-head.ts'
import { machineId } from '../record/machine-identity.ts'
import { shortNameRefusal } from '../record/machine-name.ts'
import { type RecordApiClient, recordApiClient } from '../record/record-api-client.ts'
import {
  externalDestination,
  externalKeyBody,
  loginsAfterRemoval,
  nextLogin,
  removalLogins,
  replacementAddresses,
  requireAddress,
  requireAllowedOperator,
  selectsUnmanagedKey,
  updatedLogins,
  validateMutation,
} from './ssh-external-policy.ts'
import { entryFields, externalRecord } from './ssh-external-record.ts'
import { noteExternalKeyBlock } from './ssh-external-state.ts'
import { transactKeyBlock } from './ssh-key-transaction.ts'
import {
  KeyConnectionError,
  openKeySession,
  probeKeyLogin,
  verifyWriteLogin,
} from './ssh-key-transport.ts'
import { acceptedEntries, listAcceptedSshHosts } from './ssh-list.ts'
import { allowedMachineHosts, planSshBlock } from './ssh-render.ts'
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
const dependencies = {
  recordApiClient,
  machineId,
  listAcceptedSshHosts,
  externalRecord,
  noteExternalKeyBlock,
  trustHead: readRememberedTrustLogHead,
  openKeySession,
  probeKeyLogin,
  verifyWriteLogin,
}

type Context = {
  deps: typeof dependencies
  request: Request
  hosts: SerializedSshHostEntry[]
  own: SerializedSshHostEntry | undefined
  authority: Awaited<ReturnType<typeof externalRecord>>
  env: StateEnvironment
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
  const addresses = replacementAddresses([], ctx.request.address)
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

async function addOrSet(ctx: Context, client: RecordApiClient, name: string, user: string) {
  const { request, existing } = ctx
  validateMutation(request, name, existing)
  const own = operatorHost(ctx)
  const host = existing ? entryFields(existing) : await newServer(ctx, client, name)
  if (existing) host.addresses = replacementAddresses(host.addresses, request.address)
  const login = nextLogin(request, ctx.hosts, host, user)
  requireAllowedOperator(ctx.hosts, host, login, own.machineId!)
  const logins = updatedLogins(host.logins, login, request.default)
  const address = requireAddress(host, own)
  if (!existing) host.hostKey = await confirmSshHostKey(address, request.hostKey, request.log)
  const target = { address, user, hostKey: host.hostKey }
  const record = ctx.authority.prepare(existing, { ...host, logins })
  const body = externalKeyBody(ctx.hosts, host, login)
  await transactKeyBlock({
    open: () => ctx.deps.openKeySession(target, request.via),
    body,
    async verify() {
      if ((await ctx.deps.probeKeyLogin(target)) !== 'accepted')
        throw new Error('fresh login with the machine key was refused')
    },
    record,
    retry: `${PLATFORM_SLUG} ssh ${request.verb} ${request.destination}`,
  })
  rememberBlock(ctx, host.id, user, body)
  request.log(`SSH login ${user}@${name} ${request.verb === 'add' ? 'added' : 'updated'}`)
}

function rememberBlock(ctx: Context, id: string, user: string, body: string | null) {
  try {
    ctx.deps.noteExternalKeyBlock(
      resolveStateRoot(ctx.env),
      id,
      user,
      body,
      ctx.deps.trustHead(ctx.authority.spaceId, ctx.env),
    )
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    ctx.request.log(
      `Could not remember the applied SSH block locally: ${reason.replace(/[\r\n]+/g, ' ')}`,
    )
  }
}

async function removeLogin(ctx: Context, host: SerializedSshHostEntry, login: SshLogin) {
  const { request } = ctx
  const { logins, defaultUser } = loginsAfterRemoval(host.logins, login)
  const next = logins.length ? { ...entryFields(host), logins } : null
  const record = ctx.authority.prepare(host, next)
  const destination = `${login.user}@${host.name}`
  if (request.forget) {
    const { outcome, writeError } = await record()
    if (outcome !== 'written') {
      const reason = writeError ? ` (record write failed: ${writeError})` : ''
      throw new Error(
        `cannot verify record removal${reason}; retry ${PLATFORM_SLUG} ssh remove ${destination} --forget`,
      )
    }
    const machines = allowedMachineHosts(ctx.hosts, login, host.machineId).map(({ name }) => name)
    request.log(
      `Left the managed keys on ${destination} in place (entry allows ${machines.join(', ') || 'no machines'})`,
    )
  } else {
    const own = operatorHost(ctx)
    const target = { address: requireAddress(host, own), user: login.user, hostKey: host.hostKey }
    await transactKeyBlock({
      open: () =>
        ctx.deps.openKeySession(target, request.via).catch((error) => {
          throw removalConnectionError(error, destination)
        }),
      body: null,
      async verify(actual) {
        if (planSshBlock(actual, 'authorized_keys', null, 'bottom') !== actual)
          throw new Error('managed SSH block still present')
        if (
          (await ctx.deps.probeKeyLogin(target)) === 'accepted' &&
          !selectsUnmanagedKey(actual, own.sshPublicKey!)
        )
          throw new Error('machine key still works without a matching unmanaged line')
      },
      record,
      retry: `${PLATFORM_SLUG} ssh remove ${destination}`,
    })
  }
  rememberBlock(ctx, host.id, login.user, null)
  request.log(
    next
      ? `Removed SSH login ${destination}`
      : `Removed SSH server ${host.name} with its last login`,
  )
  if (defaultUser) request.log(`Default SSH login on ${host.name} is now ${defaultUser}`)
}

function removalConnectionError(error: unknown, destination: string) {
  if (!(error instanceof KeyConnectionError)) return error
  if (error.kind === 'key-refused')
    return new Error(
      `machine key refused for ${destination}; retry ${PLATFORM_SLUG} ssh remove ${destination} --via <destination>`,
    )
  return new Error(
    `cannot reach ${destination} with its accepted SSH host key: ${error.message}; use --forget to drop only the record`,
  )
}

async function remove(ctx: Context, name: string, user?: string) {
  const { existing, request } = ctx
  if (!existing) throw new Error(`unknown SSH host ${name}`)
  const logins = removalLogins(existing, user, request.via)
  if (!user && !request.forget) {
    const address = requireAddress(existing, operatorHost(ctx))
    for (const login of logins) {
      await ctx.deps
        .verifyWriteLogin({ address, user: login.user, hostKey: existing.hostKey }, request.via)
        .catch((error) => {
          throw removalConnectionError(error, `${login.user}@${name}`)
        })
    }
  }
  let host = existing
  for (const [index, login] of logins.entries()) {
    await removeLogin(ctx, host, host.logins.find((item) => item.user === login.user)!)
    if (index === logins.length - 1) break
    const refreshed = (await ctx.deps.listAcceptedSshHosts()).find((entry) => entry.id === host.id)
    if (
      refreshed?.status !== 'accepted' ||
      !refreshed.logins.some((item) => item.user === logins[index + 1]!.user)
    )
      throw new Error(`SSH host ${name} changed during removal; inspect ssh list and retry`)
    host = acceptedEntries([refreshed])[0]!
  }
}

export async function editExternalSsh(
  request: Request,
  deps = dependencies,
  env: StateEnvironment = process.env,
): Promise<void> {
  const { name, user } = externalDestination(request.destination, request.verb !== 'remove')
  const client = deps.recordApiClient()
  const [listed, authority] = await Promise.all([
    deps.listAcceptedSshHosts(client),
    deps.externalRecord(client),
  ])
  const hosts = acceptedEntries(listed)
  const existing = hosts.find((host) => host.name === name)
  const operatorId = request.forget ? null : deps.machineId()
  const own = hosts.find((host) => operatorId && host.machineId === operatorId)
  const ctx = { deps, request, hosts, own, authority, existing, env }
  if (request.verb === 'remove') return remove(ctx, name, user)
  return addOrSet(ctx, client, name, user!)
}
