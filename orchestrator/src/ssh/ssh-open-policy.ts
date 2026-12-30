// concern: cached SSH destination and remote command policy
/** Validates the generated host directory and constructs stock SSH arguments. */

import { z } from 'zod'
import { PLATFORM_NAME, PLATFORM_SLUG } from '../../../shared/brand.ts'
import { hasRecordIdShape } from '../../../shared/record-id.ts'
import { shellQuote } from '../../../shared/shell-quote.ts'
import { SSH_HOST_TOKEN_PATTERN } from '../../../shared/ssh-host-entry.ts'

const token = z.string().regex(SSH_HOST_TOKEN_PATTERN)
const login = z.strictObject({
  user: token,
  kind: z.enum([PLATFORM_SLUG, 'external']),
  approval: z.enum(['none', 'ask']).optional(),
})
const host = z.strictObject({
  name: token,
  logins: z.array(login).min(1),
  wakeMachineId: z.string().refine(hasRecordIdShape).optional(),
})
const managedAsk = z
  .string()
  .refine((value) => Boolean(parseSshDestination(value, { requireUser: true })))
const metadata = z.strictObject({
  self: token,
  hosts: z.array(host),
  managementAskLogins: z.array(managedAsk).optional(),
})
export type SshHostMetadata = z.infer<typeof metadata>
export type OpenHost = z.infer<typeof host>

export function parseSshDestination(value: string, { requireUser }: { requireUser: boolean }) {
  const parts = value.split('@')
  if (parts.length > 2 || (requireUser && parts.length !== 2)) return undefined
  if (parts.some((part) => !SSH_HOST_TOKEN_PATTERN.test(part))) return undefined
  return { name: parts.at(-1)!, user: parts.length === 2 ? parts[0] : undefined }
}

export const hostsHeader = `# Managed by ${PLATFORM_NAME}. Changes are overwritten.`
const metadataPrefix = `# ${PLATFORM_SLUG}:ssh-hosts:v1 `
export const refreshRemedy = `run ${PLATFORM_SLUG} machine update`
export const sshWakeCommandCondition = '!command ".mutagen/agents/*/mutagen-agent*"'

export function metadataLine(self: string, hosts: OpenHost[], managementAskLogins?: string[]) {
  return metadataPrefix + JSON.stringify(metadata.parse({ self, hosts, managementAskLogins }))
}

export function readMetadata(text: string): z.infer<typeof metadata> {
  const [header, line, ...config] = text.split('\n')
  try {
    if (header !== hostsHeader || !line?.startsWith(metadataPrefix)) throw new Error()
    if (config.some((row) => row.startsWith(metadataPrefix))) throw new Error()
    const result = metadata.parse(JSON.parse(line.slice(metadataPrefix.length)))
    const names = result.hosts.map(({ name }) => name)
    const stanzas = config.filter((row) => row.startsWith('Host '))
    if (
      new Set(names).size !== names.length ||
      stanzas.join('\n') !== names.map((name) => `Host ${name}`).join('\n')
    )
      throw new Error()
    if (
      result.hosts.some(
        ({ logins }) => new Set(logins.map(({ user }) => user)).size !== logins.length,
      )
    )
      throw new Error()
    return result
  } catch {
    throw new Error(`generated SSH host metadata is invalid; ${refreshRemedy}`)
  }
}

function remoteCommand(args: readonly string[], kind: z.infer<typeof login>['kind']): string[] {
  if (!args.length) return []
  const text = args.length === 1 ? args[0]! : args.map(shellQuote).join(' ')
  if (kind === 'external') return [text]
  return [`"\${SHELL:-/bin/sh}" -lc ${shellQuote(`export PATH="$HOME/.local/bin:$PATH"; ${text}`)}`]
}

export function sshWakeArgv(platformBin: string, machineId: string): string[] {
  return [platformBin, 'machine', 'wake', machineId, '--quiet']
}

export function sshApprovalArgv(platformBin: string, login: string): string[] {
  return [platformBin, 'ssh', 'approval-check', login]
}

export function planSshOpen(
  path: string,
  contents: string,
  destination: string,
  command: readonly string[],
) {
  const { self, hosts } = readMetadata(contents)
  const parsed = parseSshDestination(destination, { requireUser: false })
  if (!parsed) {
    throw new Error(`invalid SSH destination; use ${PLATFORM_SLUG} ssh open [user@]<name>`)
  }
  const { name, user } = parsed
  if (name === self) throw new Error('SSH destination is this machine; use the local shell')
  const target = hosts.find((host) => host.name === name)
  if (!target) {
    throw new Error(
      `unknown SSH host ${name}; choose a known host (${hosts.map(({ name }) => name).join(', ') || 'none'}) or ${refreshRemedy}`,
    )
  }
  const selected =
    user === undefined ? target.logins[0] : target.logins.find((login) => login.user === user)
  if (!selected)
    throw new Error(
      `SSH user ${user} is not allowed on ${name}; choose ${target.logins.map(({ user }) => user).join(', ')}`,
    )
  return {
    argv: ['ssh', '-F', path, '--', destination, ...remoteCommand(command, selected.kind)],
    wakeMachineId: target.wakeMachineId,
  }
}
