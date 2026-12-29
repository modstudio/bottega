// concern: machine wake command presentation
/** Presents wake results and keeps quiet-mode failures to one stderr line. */

import type { MachineWakeExecutionResult } from './machine-wake-executor.ts'
import { wakeTargetRefusal } from './machine-wake-target.ts'

export type MachineWakeCommandDependencies = {
  wake: (machineName: string) => Promise<MachineWakeExecutionResult>
  log: (value: string) => void
  error: (value: string) => void
  setExitCode: (code: number) => void
}

export async function machineWakeCommand(
  machineName: string,
  quiet: boolean,
  dependencies: MachineWakeCommandDependencies,
): Promise<void> {
  try {
    const invalid = wakeTargetRefusal(machineName)
    if (invalid) throw new Error(invalid)
    const result = await dependencies.wake(machineName)
    if (!quiet) {
      const snapshot = result.snapshotId === undefined ? '' : ` from snapshot ${result.snapshotId}`
      dependencies.log(
        `${result.branch}: server ${result.serverId}${snapshot} ready in ${result.elapsedMs} ms`,
      )
    }
  } catch (error) {
    if (!quiet) throw error
    dependencies.error(
      (error instanceof Error ? error.message : String(error)).replace(/[\r\n]+/g, ' '),
    )
    dependencies.setExitCode(1)
  }
}
