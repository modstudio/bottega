// concern: machine-name-command
/** Applies machine rename and retirement after command-edge validation. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { writeMachineNames } from '../../../shared/machine-config.ts'
import { resolveMachineDisplayName } from '../../../shared/machine-label.ts'
import { machineId, machineNames } from './machine-identity.ts'
import { displayNameRefusal, type MachineNamePair, shortNameRefusal } from './machine-name.ts'
import { type RecordApiClient, recordApiClient } from './record-api-client.ts'
import { syncRecord } from './record-sync.ts'

export async function readRegisteredMachineNames(
  client: Pick<RecordApiClient, 'listMachineNames'> = recordApiClient(),
): Promise<string[]> {
  if (!client.listMachineNames)
    throw new Error('hosted record does not support machine name listing')
  const names: string[] = []
  let cursor: string | undefined
  do {
    const page = await client.listMachineNames(cursor)
    names.push(...page.names)
    cursor = page.nextCursor ?? undefined
  } while (cursor)
  return names
}

export async function claimCurrentMachineNames(names: MachineNamePair): Promise<void> {
  const result = await syncRecord({ identity: { id: machineId(), ...names } })
  if (result.machineNameRefusal) throw new Error(result.machineNameRefusal)
  writeMachineNames(names)
}

/** Renames this machine and returns the confirmation line for the surface to print. */
export async function renameMachine(input: {
  shortName?: string
  displayName?: string
}): Promise<string> {
  if (!input.shortName && !input.displayName)
    throw new Error('machine rename requires --short-name or --display-name')
  const current = machineNames()
  const names = {
    shortName: input.shortName ?? current.shortName,
    displayName: input.displayName ?? resolveMachineDisplayName(current),
  }
  const refusal = shortNameRefusal(names.shortName) ?? displayNameRefusal(names.displayName)
  if (refusal) throw new Error(refusal)
  const rename = recordApiClient().renameMachine
  if (!rename) throw new Error('hosted record does not support machine rename')
  await rename({ machineId: machineId(), ...names })
  writeMachineNames(names)
  const { bestEffortPublishAndRefreshSsh } = await import('../ssh/ssh-publish-refresh.ts')
  const { publication, refresh } = await bestEffortPublishAndRefreshSsh(
    `${PLATFORM_SLUG} machine update`,
  )
  const { bestEffortRefreshMachineLabels } = await import(
    '../machine-sleep/machine-label-refresh.ts'
  )
  const labels = await bestEffortRefreshMachineLabels(`${PLATFORM_SLUG} machine update`)
  return [`${renameConfirmation(names)}; ${publication.message}`, refresh, labels]
    .filter(Boolean)
    .join('\n')
}

/** The confirmation line machine rename prints: the names the record now holds. */
export const renameConfirmation = (names: MachineNamePair) =>
  `renamed: short name ${names.shortName}, display name ${names.displayName}`

export async function retireMachine(shortName: string): Promise<string> {
  const refusal = shortNameRefusal(shortName)
  if (refusal) throw new Error(refusal)
  const retire = recordApiClient().retireMachine
  if (!retire) throw new Error('hosted record does not support machine retirement')
  return (await retire(shortName)).machineId
}
