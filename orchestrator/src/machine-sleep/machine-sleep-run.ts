// concern: machine sleep live service
/** Wires the provider and quiesce adapters only after the idle decision says sleep. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { readMachineValue, storedMachineNames } from '../../../shared/machine-config.ts'
import { machineId, machineNames } from '../record/machine-identity.ts'
import { RefusalError } from '../refusal-error.ts'
import { briefOpenSessions } from '../session/session-brief-step.ts'
import { createHetznerClient } from './hetzner-client.ts'
import { hasMachineSleepRunSince } from './machine-sleep-adapters.ts'
import { machineSleepEvaluation } from './machine-sleep-command.ts'
import { requireValidBriefMinutes } from './machine-sleep-config.ts'
import { executeMachineSleep, type MachineSleepExecutionResult } from './machine-sleep-executor.ts'
import { recordMachineSleepFailure, trackMachineSleepFailures } from './machine-sleep-failures.ts'
import { quiesceMachineForSleep, restoreMachineSleepResources } from './machine-sleep-quiesce.ts'

async function runMachineSleep(): Promise<MachineSleepExecutionResult> {
  const briefMinutes = Number(readMachineValue('machine.sleep.brief_minutes'))
  requireValidBriefMinutes(briefMinutes)
  return executeMachineSleep(
    {
      machineName: machineNames().shortName,
      machineId: machineId(),
      formerNames: storedMachineNames()?.formerShortNames ?? [],
      keepSnapshots: Number(readMachineValue('machine.sleep.keep_snapshots')),
    },
    {
      client: await createHetznerClient(),
      briefSessions: () =>
        briefOpenSessions({
          boundMs: briefMinutes * 60_000,
          retryCommand: `${PLATFORM_SLUG} machine sleep --if-idle`,
        }),
      quiesce: quiesceMachineForSleep,
      restore: restoreMachineSleepResources,
      wait: Bun.sleep,
      now: () => performance.now(),
      wallNow: Date.now,
      recheck: async () => (await machineSleepEvaluation()).verdict,
      hasRunSince: hasMachineSleepRunSince,
    },
  )
}

export type MachineSleepIfIdleDependencies = {
  evaluate: typeof machineSleepEvaluation
  execute: () => Promise<MachineSleepExecutionResult>
  env?: NodeJS.ProcessEnv
}

async function evaluateForSleep({ evaluate, env }: MachineSleepIfIdleDependencies) {
  try {
    const evaluation = await evaluate()
    if (evaluation.verdict.verdict === 'report')
      recordMachineSleepFailure(evaluation.verdict.reason, env)
    return evaluation
  } catch (error) {
    if (
      !(
        error instanceof RefusalError && error.refusalDetail.code === 'machine-sleep.provider-unset'
      )
    )
      recordMachineSleepFailure(error instanceof Error ? error.message : String(error), env)
    throw error
  }
}

export async function machineSleepIfIdle(
  dependencies: MachineSleepIfIdleDependencies = {
    evaluate: machineSleepEvaluation,
    execute: runMachineSleep,
  },
) {
  const evaluation = await evaluateForSleep(dependencies)
  if (evaluation.verdict.verdict !== 'sleep') {
    return { evaluation, execution: null }
  }
  return {
    evaluation,
    execution: await trackMachineSleepFailures(dependencies.execute, dependencies.env),
  }
}
