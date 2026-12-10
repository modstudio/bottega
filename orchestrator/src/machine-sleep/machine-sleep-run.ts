// concern: machine sleep live service
/** Wires the provider and quiesce adapters only after the idle decision says sleep. */

import { readMachineValue } from '../../../shared/machine-config.ts'
import { machineNames } from '../record/machine-identity.ts'
import { createHetznerClient } from './hetzner-client.ts'
import { machineSleepEvaluation } from './machine-sleep-command.ts'
import { executeMachineSleep, type MachineSleepExecutionResult } from './machine-sleep-executor.ts'
import { quiesceMachineForSleep, restoreMachineSleepResources } from './machine-sleep-quiesce.ts'

async function runMachineSleep(): Promise<MachineSleepExecutionResult> {
  return executeMachineSleep(
    {
      machineName: machineNames().shortName,
      keepSnapshots: Number(readMachineValue('machine.sleep.keep_snapshots')),
    },
    {
      client: await createHetznerClient(),
      quiesce: quiesceMachineForSleep,
      restore: restoreMachineSleepResources,
      wait: Bun.sleep,
    },
  )
}

export type MachineSleepIfIdleDependencies = {
  evaluate: typeof machineSleepEvaluation
  execute: () => Promise<MachineSleepExecutionResult>
}

export async function machineSleepIfIdle(
  dependencies: MachineSleepIfIdleDependencies = {
    evaluate: machineSleepEvaluation,
    execute: runMachineSleep,
  },
) {
  const evaluation = await dependencies.evaluate()
  if (evaluation.verdict.verdict !== 'sleep') {
    return { evaluation, execution: null }
  }
  return { evaluation, execution: await dependencies.execute() }
}
