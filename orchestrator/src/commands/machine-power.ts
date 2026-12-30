// concern: cli
/** Registers the verbs that put this machine to sleep and bring a machine back. */

import type { Command } from 'commander'

type Presentation = {
  log: (message: string) => void
  error: (message: string) => void
  setExitCode: (code: number) => void
}

export function registerMachinePowerCommands(program: Command, presentation: Presentation): void {
  registerMachineSleepCommand(program, presentation)
  registerMachineWakeCommand(program, presentation)
}

function registerMachineSleepCommand(program: Command, presentation: Presentation): void {
  program
    .command('sleep')
    .description('report whether this machine is idle enough to sleep')
    .option('--dry-run', 'print the verdict without taking provider action')
    .option('--if-idle', 'sleep the opted-in machine when every idle fact permits it')
    .allowExcessArguments(false)
    .action(async (options) => {
      if (Boolean(options.dryRun) === Boolean(options.ifIdle)) {
        throw new Error('machine sleep requires exactly one of --dry-run or --if-idle')
      }
      const { formatMachineSleepReport, machineSleepEvaluation } = await import(
        '../machine-sleep/machine-sleep-command.ts'
      )
      if (options.dryRun) {
        const evaluation = await machineSleepEvaluation()
        presentation.log(formatMachineSleepReport(evaluation.facts, evaluation.verdict))
        return
      }
      const { machineSleepIfIdle } = await import('../machine-sleep/machine-sleep-run.ts')
      const { evaluation, execution } = await machineSleepIfIdle()
      presentation.log(formatMachineSleepReport(evaluation.facts, evaluation.verdict))
      if (!execution) return
      if (execution.status === 'kept') {
        const message = `machine sleep kept the server up: ${execution.error}`
        if (execution.failure) throw new Error(message)
        presentation.log(message)
        return
      }
      presentation.log(
        `deleted: snapshot ${execution.snapshotId} is available and the server delete was accepted`,
      )
    })
}

function registerMachineWakeCommand(program: Command, presentation: Presentation): void {
  program
    .command('wake <machine>')
    .description(
      'wake by machine UUID, current short name or former short name and wait for SSH. Waking needs the hosted record for the provider credential.',
    )
    .option('--quiet', 'print nothing on success and one stderr line on refusal')
    .allowExcessArguments(false)
    .action(async (machine, options) => {
      const { machineWakeCommand } = await import('../machine-sleep/machine-wake-command.ts')
      await machineWakeCommand(String(machine), Boolean(options.quiet), {
        wake: (await import('../machine-sleep/machine-wake-run.ts')).machineWake,
        log: presentation.log,
        error: presentation.error,
        setExitCode: presentation.setExitCode,
      })
    })
}
