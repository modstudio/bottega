// concern: clearing a refused external SSH server and recovering its login settings
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { shellQuote } from '../../../shared/shell-quote.ts'
import type { SshAddress, SshLogin } from '../../../shared/ssh-host-entry.ts'
import type { StateEnvironment } from '../../../shared/state-directory.ts'
import type { sshApprovalRefusal } from './ssh-approval-check.ts'
import type { externalRecord } from './ssh-external-record.ts'
import { readSshApprovalHosts } from './ssh-hosts-file.ts'
import { type ListedSshHost, type ParsedRefusedSshHost, sshHostRefusal } from './ssh-list.ts'
import { readMetadata, type SshHostMetadata } from './ssh-open-policy.ts'
import { orderedLogins } from './ssh-render.ts'

type Request = { verb: 'add' | 'set' | 'remove'; forget?: boolean; log(line: string): void }

function refusedTarget(
  listed: readonly ListedSshHost[],
  name: string,
  user: string | undefined,
  request: Pick<Request, 'verb' | 'forget'>,
): ParsedRefusedSshHost | undefined {
  if (listed.some((entry) => entry.name === name && entry.status === 'accepted')) return
  const matches = listed.filter(
    (entry): entry is ParsedRefusedSshHost =>
      entry.name === name && entry.status === 'refused' && entry.reason !== 'invalid-entry',
  )
  const servers = matches.filter(({ machineId }) => machineId === null)
  if (servers.length > 1) {
    throw new Error(
      `SSH host ${name} matches multiple refused server entries (${servers.map(({ reason }) => reason).join(', ')}); run ${PLATFORM_SLUG} ssh list`,
    )
  }
  const target = servers[0] ?? matches[0]
  if (!target) return
  const refusal = sshHostRefusal(target)
  if (target.machineId || (request.verb === 'remove' && request.forget && user !== undefined))
    throw new Error(refusal)
  if (request.verb !== 'remove' || !request.forget)
    throw new Error(`${refusal}, then run ${PLATFORM_SLUG} ssh add`)
  return target
}

function repairApprovals(entry: ParsedRefusedSshHost, metadata: SshHostMetadata | undefined) {
  const suffix = `@${entry.name}`
  const approvals = new Set(
    entry.logins.filter(({ approval }) => approval === 'ask').map(({ user }) => user + suffix),
  )
  const cached = metadata?.hosts.find(({ name }) => name === entry.name)
  for (const { approval, user } of cached?.logins ?? []) {
    if (approval === 'ask') approvals.add(user + suffix)
  }
  for (const login of metadata?.managementAskLogins ?? []) {
    if (login.endsWith(suffix)) approvals.add(login)
  }
  return approvals
}

function addressArgument({ network, host, port }: SshAddress): string {
  return `${network}=${host.includes(':') ? `[${host}]` : host}:${port}`
}

function loginRecoveryLines(
  destination: string,
  login: SshLogin,
  names: ReadonlyMap<string, string>,
  ask: boolean,
  addresses?: string[],
): string[] {
  const lines: string[] = []
  const machineNames =
    login.allowedMachineIds === 'all'
      ? ['all']
      : login.allowedMachineIds.flatMap((id) => names.get(id) ?? [])
  const omitted =
    login.allowedMachineIds === 'all' ? 0 : login.allowedMachineIds.length - machineNames.length
  if (omitted)
    lines.push(`${destination} omitted ${omitted} machine IDs without an accepted machine.`)
  const missing = [
    ...(addresses?.length === 0 ? ['--address'] : []),
    ...(!machineNames.length ? ['--machines'] : []),
  ]
  if (missing.length)
    lines.push(
      `${destination} is missing ${missing.join(' and ')}. Edit the command before running it.`,
    )
  // A comma list selects the literal machine named all and the parser deduplicates it.
  const selection =
    login.allowedMachineIds !== 'all' && machineNames.join(',') === 'all'
      ? 'all,all'
      : machineNames.join(',') || '<machine>,...'
  const options = [
    ...(addresses
      ? (addresses.length ? addresses : ['<network>=<host>:<port>']).flatMap((value) => [
          '--address',
          shellQuote(value),
        ])
      : []),
    '--machines',
    shellQuote(selection),
    ...(ask ? ['--approval', shellQuote('ask')] : []),
  ]
  lines.push([`${PLATFORM_SLUG} ssh add`, shellQuote(destination), ...options].join(' '))
  return lines
}

function recoveryLines(
  entry: ParsedRefusedSshHost,
  listed: readonly ListedSshHost[],
  approvals: ReadonlySet<string>,
): string[] {
  const names = new Map(
    listed.flatMap(({ status, machineId, name }) =>
      status === 'accepted' && machineId ? [[machineId, name] as const] : [],
    ),
  )
  const lines = [
    `Left the keys on ${entry.name} in place. Adding the server again rewrites them.`,
    'Check these values before using them. They came from a refused entry.',
  ]
  const addresses = entry.addresses.map(addressArgument)
  const destinations = new Set<string>()
  for (const [index, login] of orderedLogins(entry.logins).entries()) {
    const destination = `${login.user}@${entry.name}`
    destinations.add(destination)
    lines.push(
      ...loginRecoveryLines(
        destination,
        login,
        names,
        approvals.has(destination),
        index ? undefined : addresses,
      ),
    )
  }
  const cachedOnly = [...approvals].filter((login) => !destinations.has(login))
  if (cachedOnly.length)
    lines.push(`This machine also knew these logins requiring approval: ${cachedOnly.join(', ')}.`)
  return lines
}

export async function clearRefusedSshHost(input: {
  listed: readonly ListedSshHost[]
  request: Request
  name: string
  user: string | undefined
  authority: Pick<Awaited<ReturnType<typeof externalRecord>>, 'prepare'>
  env: StateEnvironment
  approvalRefusal: typeof sshApprovalRefusal
  forgetBlock(id: string, user: string): void
}): Promise<boolean> {
  const { listed, request, name, user, authority, env, approvalRefusal, forgetBlock } = input
  const entry = refusedTarget(listed, name, user, request)
  if (!entry) return false
  const file = readSshApprovalHosts(env)
  const approvals = repairApprovals(entry, file && readMetadata(file.text))
  for (const login of approvals) {
    const reason = approvalRefusal(login, env)
    if (reason) throw new Error(`${reason} You can run the command in your own terminal.`)
  }
  const { status: _status, reason: _reason, ...previous } = entry
  const result = await authority.prepare(previous, null)()
  if (result.outcome !== 'written') {
    const detail = result.writeError ? ` (record write failed: ${result.writeError})` : ''
    throw new Error(
      `cannot verify record removal${detail}; retry ${PLATFORM_SLUG} ssh remove ${name} --forget`,
    )
  }
  for (const login of entry.logins) forgetBlock(entry.id, login.user)
  for (const line of recoveryLines(entry, listed, approvals)) request.log(line)
  return true
}
