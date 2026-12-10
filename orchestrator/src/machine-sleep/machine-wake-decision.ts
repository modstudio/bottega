// concern: machine wake provider decision
/** Decides the wake branch from provider facts without performing I/O. */

import type { HetznerImage, HetznerServer } from './hetzner-client.ts'

export type MachineWakeDecision =
  | { kind: 'running'; server: HetznerServer }
  | { kind: 'power-on'; server: HetznerServer }
  | { kind: 'wait'; server: HetznerServer }
  | { kind: 'recreate'; snapshots: HetznerImage[] }
  | { kind: 'refuse'; cause: MachineWakeRefusalCause; reason: string }

export type MachineWakeRefusalCause = 'duplicate-servers' | 'unsettled-status' | 'no-snapshot'

export function decideMachineWake(input: {
  machineName: string
  servers: readonly HetznerServer[]
  snapshots?: readonly HetznerImage[]
}): MachineWakeDecision {
  if (input.servers.length > 1) {
    return {
      kind: 'refuse',
      cause: 'duplicate-servers',
      reason: `more than one server is labeled ${input.machineName}: ${input.servers
        .map(({ id }) => id)
        .join(', ')}`,
    }
  }
  const server = input.servers[0]
  if (server) {
    if (server.status === 'running') return { kind: 'running', server }
    if (server.status === 'off') return { kind: 'power-on', server }
    if (server.status === 'starting' || server.status === 'initializing')
      return { kind: 'wait', server }
    return {
      kind: 'refuse',
      cause: 'unsettled-status',
      reason: `server ${server.id} has status ${server.status}`,
    }
  }

  const snapshots = [...(input.snapshots ?? [])]
    .filter(({ status }) => status === 'available')
    .sort((left, right) => Date.parse(right.created) - Date.parse(left.created))
  if (snapshots.length === 0) {
    return {
      kind: 'refuse',
      cause: 'no-snapshot',
      reason: `no machine or sleep snapshot is labeled ${input.machineName}`,
    }
  }
  return { kind: 'recreate', snapshots }
}
