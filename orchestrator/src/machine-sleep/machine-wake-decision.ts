// concern: machine wake provider decision
/** Decides the wake branch from provider facts without performing I/O. */

import type { HetznerImage, HetznerServer } from './hetzner-client.ts'

export type MachineWakeDecision =
  | { kind: 'running'; server: HetznerServer }
  | { kind: 'power-on'; server: HetznerServer }
  | { kind: 'recreate'; snapshots: HetznerImage[] }
  | { kind: 'refuse'; reason: string }

export function decideMachineWake(input: {
  machineName: string
  servers: readonly HetznerServer[]
  snapshots?: readonly HetznerImage[]
}): MachineWakeDecision {
  if (input.servers.length > 1) {
    return {
      kind: 'refuse',
      reason: `more than one server is labeled ${input.machineName}: ${input.servers
        .map(({ id }) => id)
        .join(', ')}`,
    }
  }
  const server = input.servers[0]
  if (server)
    return server.status === 'running' ? { kind: 'running', server } : { kind: 'power-on', server }

  const snapshots = [...(input.snapshots ?? [])].sort(
    (left, right) => Date.parse(right.created) - Date.parse(left.created),
  )
  if (snapshots.length === 0) {
    return {
      kind: 'refuse',
      reason: `no machine or sleep snapshot is labeled ${input.machineName}`,
    }
  }
  return { kind: 'recreate', snapshots }
}
