// concern: ordered, repeatable machine retirement
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { localMachine } from '../../../shared/hosted-secret-row.ts'
import { shellQuote } from '../../../shared/shell-quote.ts'
import type { SerializedSshHostEntry } from '../../../shared/ssh-host-entry.ts'
import { verifiedTrustLogForSpace } from '../../../shared/trust-log-keys.ts'
import { hostedConfigClient } from '../config/hosted-config-call-outcome.ts'
import { machineRevoke, revokeRetry } from '../config/machine-identity.ts'
import { machineId } from '../record/machine-identity.ts'
import type { MachineRetirementMatch } from '../record/machine-name-resolution.ts'
import { recordApiClient } from '../record/record-api-client.ts'
import {
  heldKey,
  type RetirementSpace,
  type RetirementSpaces,
  retirementEntries,
  retirementKey,
  retirementSpaces,
  uniqueRetirementTarget,
} from './machine-retire-plan.ts'
import { entryFields, externalRecord } from './ssh-external-record.ts'
import { readEverySshHost } from './ssh-list.ts'
import { refreshSshFiles } from './ssh-refresh.ts'

export type RetirementConfirmation = {
  machine: MachineRetirementMatch
  keyId: string | undefined
  spaces: string[]
  entries: string[]
}

type RetirementRequest = {
  target: string
  keyId?: string
  yes: boolean
  confirm(plan: RetirementConfirmation): Promise<boolean>
  log(message: string): void
}

type RetirementPorts = {
  localId(): string
  localKeyId(): Promise<string>
  lookup(target: string): Promise<MachineRetirementMatch[]>
  entries(): Promise<SerializedSshHostEntry[]>
  spaces(): Promise<RetirementSpaces<Omit<RetirementSpace, 'state'>>>
  trust(spaceId: string): Promise<RetirementSpace['state']>
  resign(entry: SerializedSshHostEntry): Promise<void>
  revoke(keyId: string, spaceId: string): Promise<string[]>
  remove(entry: SerializedSshHostEntry): Promise<void>
  retire(machineId: string): Promise<unknown>
  refresh(): Promise<void>
}

function dependencies(log: RetirementRequest['log']): RetirementPorts {
  const client = recordApiClient()
  const config = hostedConfigClient()
  return {
    localId: machineId,
    localKeyId: async () => (await localMachine()).keyId,
    async lookup(target) {
      if (!client.lookupMachineRetirement)
        throw new Error('update the record service to enable retirement lookup')
      return client.lookupMachineRetirement(target)
    },
    entries: () => readEverySshHost(client),
    spaces: async () => retirementSpaces(await client.whoami()),
    trust: async (space) => (await verifiedTrustLogForSpace(config, space)).state,
    async resign(entry) {
      const authority = await externalRecord(client)
      const result = await authority.prepare(entry, entryFields(entry))()
      if (result.outcome !== 'written')
        throw new Error(result.writeError ?? 're-signed entry could not be verified')
    },
    async revoke(key, space) {
      return (await machineRevoke(key, config, space)).warnings ?? []
    },
    async remove(entry) {
      const authority = await externalRecord(client)
      const result = await authority.prepare(entry, null)()
      if (result.outcome !== 'written')
        throw new Error(result.writeError ?? 'host removal could not be verified')
    },
    async retire(machineId) {
      if (!client.retireMachine) throw new Error('update the record service to enable retirement')
      await client.retireMachine({ machineId })
    },
    async refresh() {
      const result = await refreshSshFiles()
      if (result.status === 'busy') throw new Error('another SSH refresh is running')
      if (result.tunnelMessage) log(result.tunnelMessage)
      if (result.failures?.length) throw new Error(result.failures.join('\n'))
    },
  }
}

type RetirementStep = <T>(name: string, work: () => T | Promise<T>) => Promise<T>

async function prepareRetirement(
  machine: MachineRetirementMatch,
  request: RetirementRequest,
  deps: RetirementPorts,
  step: RetirementStep,
) {
  const entries = await step('read SSH entries', deps.entries)
  const target = entries.find(({ machineId }) => machineId === machine.id)
  const listed = await step('list writable spaces', deps.spaces)
  const withTrust = async (space: Omit<RetirementSpace, 'state'>) => ({
    ...space,
    state: await step(`read trust for ${space.slug}`, () => deps.trust(space.spaceId)),
  })
  const spaces: RetirementSpaces = { personal: await withTrust(listed.personal), others: [] }
  for (const space of listed.others) spaces.others.push(await withTrust(space))
  const keyId =
    target || request.keyId !== undefined
      ? await step('identify trust key', async () =>
          retirementKey({
            ownKey: await deps.localKeyId(),
            explicit: request.keyId,
            target,
            entries,
            spaces,
          }),
        )
      : undefined
  // Personal first: it is the one other machines read before they accept an SSH key.
  const affected = keyId
    ? [spaces.personal, ...spaces.others].filter((space) => heldKey(space, keyId))
    : []
  const { replacements, notices } = keyId
    ? retirementEntries(entries, machine.id, keyId, spaces.personal.state)
    : { replacements: [], notices: [] }
  return { target, keyId, affected, replacements, notices }
}

/** One space that cannot be revoked must not leave the key trusted in the spaces after it. */
async function revokeEverywhere(
  keyId: string,
  spaces: readonly RetirementSpace[],
  request: RetirementRequest,
  deps: RetirementPorts,
): Promise<void> {
  const failures: string[] = []
  for (const { spaceId, slug } of spaces) {
    try {
      for (const warning of await deps.revoke(keyId, spaceId)) request.log(warning)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      failures.push(`${slug}: ${message}. Space retry: ${revokeRetry(keyId, slug)}`)
    }
  }
  if (failures.length) throw new Error(failures.join('\n'))
}

export async function retireMachine(
  request: RetirementRequest,
  deps: RetirementPorts = dependencies(request.log),
): Promise<void> {
  // Once the key is known the retry names it, because a rerun may no longer have the entry to infer it from.
  let retryKey = request.keyId
  const retry = () =>
    [
      PLATFORM_SLUG,
      'machine',
      'retire',
      shellQuote(request.target),
      ...(retryKey !== undefined ? ['--key', shellQuote(retryKey)] : []),
      ...(request.yes ? ['--yes'] : []),
    ].join(' ')
  const step: RetirementStep = async (name, work) => {
    try {
      return await work()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new Error(`Machine retirement at ${name}: ${message}\nRetry: ${retry()}`, {
        cause: error,
      })
    }
  }
  const machine = await step('resolve machine', async () => {
    const match = uniqueRetirementTarget(request.target, await deps.lookup(request.target))
    if (match.id === deps.localId()) throw new Error('cannot retire this machine from itself')
    return match
  })
  const { target, keyId, affected, replacements, notices } = await prepareRetirement(
    machine,
    request,
    deps,
    step,
  )
  retryKey = keyId
  if (!request.yes)
    await step('confirm retirement', async () => {
      if (
        !(await request.confirm({
          machine,
          keyId,
          spaces: affected.map(({ slug }) => slug),
          entries: replacements.map(({ name }) => name),
        }))
      )
        throw new Error('machine retirement was not confirmed')
    })
  for (const notice of notices) request.log(notice)
  if (keyId) {
    for (const entry of replacements)
      await step(`re-sign SSH entry ${entry.name}`, () => deps.resign(entry))
    await step('revoke trust', () => revokeEverywhere(keyId, affected, request, deps))
  } else request.log('No SSH host entry was present. No trust key was revoked.')
  // Retired first: from then on the record refuses the entry, so a concurrent edit cannot bring it back.
  if (!machine.retired) await step('set retired_at', () => deps.retire(machine.id))
  if (target && keyId) await step(`delete SSH entry ${target.name}`, () => deps.remove(target))
  request.log(`Retired ${machine.shortName ?? machine.id} (${machine.id}).`)
  if (keyId)
    request.log(
      'Other machines drop the key at their next refresh. Offline machines refresh after they wake.',
    )
  await step('refresh SSH files', deps.refresh)
}
