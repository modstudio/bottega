// concern: setup ssh wake hook
/** Renders and owns the opt-in machine-wake block in the user's SSH config. */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { readMachineValue } from '../../../shared/machine-config.ts'
import { bottegaEntryArgv } from '../../../shared/self-spawn.ts'
import { managedTextBlockPlan } from '../recipe/env-file.ts'
import { shortNameRefusal } from '../record/machine-name.ts'
import { managedSshFiles } from '../ssh/ssh-file-layout.ts'

export const SSH_WAKE_START = `# >>> ${PLATFORM_SLUG} machine wake >>>`
export const SSH_WAKE_END = `# <<< ${PLATFORM_SLUG} machine wake <<<`

export type SshWakeHost = { alias: string; machineName: string }
export type SshWakePlanFact = { hosts: SshWakeHost[]; residue: boolean }

function readIfPresent(path: string): Promise<string | null> {
  return readFile(path, 'utf8').catch((error) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  })
}

export function parseSshWakeHosts(
  value: string,
  tunnels: readonly { alias: string; name: string }[] = [],
): SshWakeHost[] {
  if (!value.trim()) return []
  return value.split(',').map((entry) => {
    const [alias, machineName, ...rest] = entry.split('=').map((part) => part.trim())
    const tunnelName = tunnels.find((tunnel) => tunnel.alias === alias)?.name
    const resolvedName = tunnelName ?? machineName
    const invalidMachineName = resolvedName ? shortNameRefusal(resolvedName) : null
    if (
      rest.length ||
      !alias ||
      !resolvedName ||
      !/^[A-Za-z0-9._-]+$/.test(alias) ||
      invalidMachineName
    ) {
      throw new Error(
        `machine.wake.ssh_hosts entry ${JSON.stringify(entry)} must be <ssh-alias>=<short-name>${invalidMachineName ? ` where the ${invalidMachineName}` : ''}; edit the key, then retry ${PLATFORM_SLUG} machine setup`,
      )
    }
    return { alias, machineName: resolvedName }
  })
}

function renderSshWakeBlock(hosts: readonly SshWakeHost[], platformBin: string): string {
  return [
    ...hosts.map(
      ({ alias, machineName }) =>
        `Match originalhost ${alias} exec ${JSON.stringify(`${platformBin} machine wake ${machineName} --quiet`)}`,
    ),
    'Match all',
  ].join('\n')
}

/** The aliases the managed wake block already wakes, read in the form it is rendered in. */
export function sshWakeBlockAliases(config: string): Set<string> {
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

export function planSshWakeText(
  current: string,
  hosts: readonly SshWakeHost[],
  platformBin: string,
): string {
  const planned = managedTextBlockPlan(
    current,
    SSH_WAKE_START,
    SSH_WAKE_END,
    hosts.length ? renderSshWakeBlock(hosts, platformBin) : null,
  )
  if (!planned.ok)
    throw new Error(
      `${planned.reason}; repair ~/.ssh/${managedSshFiles.config}, then retry ${PLATFORM_SLUG} machine setup`,
    )
  return planned.text
}

function sshConfigPath(environment: Record<string, string | undefined> = process.env): string {
  const home = environment.HOME
  if (!home) throw new Error(`HOME is unset; set HOME, then retry ${PLATFORM_SLUG} machine setup`)
  return join(home, '.ssh', managedSshFiles.config)
}

export async function gatherSshWakePlanFact(
  environment: Record<string, string | undefined> = process.env,
  tunnels: readonly { alias: string; name: string }[] = [],
): Promise<SshWakePlanFact> {
  const hosts = parseSshWakeHosts(readMachineValue('machine.wake.ssh_hosts', environment), tunnels)
  const current = await readIfPresent(sshConfigPath(environment))
  return { hosts, residue: current?.includes(SSH_WAKE_START) ?? false }
}

export async function applySshWake(
  hosts: readonly SshWakeHost[],
  environment: Record<string, string | undefined> = process.env,
  platformBin = bottegaEntryArgv(PLATFORM_SLUG)[0]!,
): Promise<{ status: 'applied' | 'unchanged'; message: string | null }> {
  const path = sshConfigPath(environment)
  const current = (await readIfPresent(path)) ?? ''
  const next = planSshWakeText(current, hosts, platformBin)
  if (next === current) return { status: 'unchanged', message: null }
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = `${path}.${PLATFORM_SLUG}-${process.pid}-${Date.now()}`
  await writeFile(temporary, next, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
  await rename(temporary, path)
  return { status: 'applied', message: null }
}
