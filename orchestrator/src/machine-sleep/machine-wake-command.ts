// concern: machine wake command presentation
/** Presents wake results and keeps quiet-mode failures to one stderr line. */

import { shortNameRefusal } from '../record/machine-name.ts'
import { machineWake } from './machine-wake-run.ts'

export type MachineWakeCommandDependencies = {
  wake: typeof machineWake
  log: (value: string) => void
  error: (value: string) => void
  setExitCode: (code: number) => void
}

export async function machineWakeCommand(
  machineName: string,
  quiet: boolean,
  dependencies: MachineWakeCommandDependencies = {
    wake: machineWake,
    log: console.log,
    error: console.error,
    setExitCode: (code) => {
      process.exitCode = code
    },
  },
): Promise<void> {
  try {
    const invalid = shortNameRefusal(machineName)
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
      (error instanceof Error ? error.message : String(error)).replaceAll('\n', ' '),
    )
    dependencies.setExitCode(1)
  }
}
