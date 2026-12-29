// concern: machine wake live service
/** Wires the provider and TCP adapters for the public machine wake verb. */

import { createConnection } from 'node:net'
import { recordApiClient } from '../record/record-api-client.ts'
import { createHetznerClient } from './hetzner-client.ts'
import {
  executeMachineWake,
  type MachineWakeExecutionResult,
  type MachineWakeExecutorDependencies,
} from './machine-wake-executor.ts'
import { resolveWakeTarget } from './machine-wake-target.ts'

export function tcpPortReachable(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host, port })
    let settled = false
    const finish = (reachable: boolean) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(reachable)
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
}

export async function machineWake(
  machineName: string,
  dependencies?: MachineWakeExecutorDependencies & {
    resolveName: Parameters<typeof resolveWakeTarget>[1]
  },
): Promise<MachineWakeExecutionResult> {
  const target = await resolveWakeTarget(
    machineName,
    dependencies?.resolveName ??
      (async (name) => {
        const resolveName = recordApiClient().resolveMachineName
        if (!resolveName) throw new Error('the record does not support machine name resolution')
        return resolveName(name)
      }),
  )
  return executeMachineWake(
    target,
    dependencies ?? {
      client: await createHetznerClient(),
      wait: Bun.sleep,
      probePort: tcpPortReachable,
    },
  )
}
