// concern: owning machine's provider labels
/** Reads only this server, its attached IPs and its own sleep snapshots. */

import { readMachineValue, storedMachineNames } from '../../../shared/machine-config.ts'
import { machineId, machineNames } from '../record/machine-identity.ts'
import { createHetznerClient, type HetznerClient } from './hetzner-client.ts'
import { machineLabelsUpdate } from './machine-resource-labels.ts'
import { listMachineSleepSnapshots } from './machine-sleep-snapshots.ts'

async function refreshMachineLabels(
  client: HetznerClient,
  id: string,
  name: string,
  formerNames: readonly string[],
): Promise<void> {
  const server = await client.getServer(await client.readOwnServerId())
  const { ipv4, ipv6 } = server.public_net
  if (!ipv4 || !ipv6) throw new Error(`server ${server.id} does not have both primary IPs`)
  const [ip4, ip6, snapshots] = await Promise.all([
    client.getPrimaryIp(ipv4.id),
    client.getPrimaryIp(ipv6.id),
    listMachineSleepSnapshots(client, id, [name, ...formerNames]),
  ])
  const serverLabels = machineLabelsUpdate(server.labels, id, name)
  if (serverLabels) await client.updateServerLabels(server.id, serverLabels)
  for (const ip of [ip4, ip6]) {
    const labels = machineLabelsUpdate(ip.labels, id, name)
    if (labels) await client.updatePrimaryIp(ip.id, { labels })
  }
  for (const image of snapshots) {
    const labels = machineLabelsUpdate(image.labels, id, name)
    if (labels) await client.updateImageLabels(image.id, labels)
  }
}

export async function bestEffortRefreshMachineLabels(
  retryCommand: string,
  dependencies = {
    provider: () => readMachineValue('machine.sleep.provider'),
    client: createHetznerClient,
    identity: () => ({
      id: machineId(),
      name: machineNames().shortName,
      formerNames: storedMachineNames()?.formerShortNames ?? [],
    }),
  },
): Promise<string | null> {
  try {
    if (dependencies.provider() !== 'hetzner') return null
    const { id, name, formerNames } = dependencies.identity()
    await refreshMachineLabels(await dependencies.client(), id, name, formerNames)
    return null
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    return `Hetzner label refresh skipped: ${reason.replace(/[\r\n]+/g, ' ')}; retry ${retryCommand}`
  }
}
