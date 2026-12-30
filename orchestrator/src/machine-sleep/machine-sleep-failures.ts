// concern: machine-local sleep failure streak

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { readMachineFileValue } from '../../../shared/machine-config.ts'
import { concernStateDirectory } from '../../../shared/state-directory.ts'
import {
  type MachineSleepFailureStreak,
  type MachineSleepStreakEvent,
  nextMachineSleepStreak,
} from './machine-sleep-decision.ts'
import type { MachineSleepExecutionResult } from './machine-sleep-executor.ts'

const streakSchema = z.object({
  count: z.number().int().positive(),
  error: z.string(),
  at: z.string().datetime(),
})

function failurePath(env: NodeJS.ProcessEnv): string {
  return join(concernStateDirectory('orchestrator', env), 'machine-sleep-failures.json')
}

function readStreak(path: string): MachineSleepFailureStreak | null {
  try {
    return streakSchema.parse(JSON.parse(readFileSync(path, 'utf8')))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

function writeStreak(path: string, streak: MachineSleepFailureStreak): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = `${path}.${crypto.randomUUID()}.tmp`
  try {
    writeFileSync(temporary, `${JSON.stringify(streak)}\n`, { mode: 0o600 })
    renameSync(temporary, path)
  } finally {
    rmSync(temporary, { force: true })
  }
}

function applyStreakEvent(
  path: string,
  previous: MachineSleepFailureStreak | null,
  event: MachineSleepStreakEvent,
): void {
  const next = nextMachineSleepStreak(previous, event)
  if (next) bestEffortStreakIO('write', () => writeStreak(path, next))
  else if (event.kind === 'deleted')
    bestEffortStreakIO('remove', () => rmSync(path, { force: true }))
}

function failureEvent(error: string, now: () => number): MachineSleepStreakEvent {
  return { kind: 'failure', error, at: new Date(now()).toISOString() }
}

export function recordMachineSleepFailure(
  error: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const path = bestEffortStreakIO('locate', () => failurePath(env))
  if (!path) return
  const previous = bestEffortStreakIO('read', () => readStreak(path)) ?? null
  applyStreakEvent(path, previous, failureEvent(error, Date.now))
}

function bestEffortStreakIO<T>(action: string, operation: () => T): T | undefined {
  try {
    return operation()
  } catch (error) {
    console.error(`machine sleep: could not ${action} the failure streak: ${String(error)}`)
  }
}

export async function trackMachineSleepFailures(
  execute: () => Promise<MachineSleepExecutionResult>,
  env: NodeJS.ProcessEnv = process.env,
  now: () => number = Date.now,
): Promise<MachineSleepExecutionResult> {
  const path = bestEffortStreakIO('locate', () => failurePath(env))
  if (!path) return execute()
  const previous = bestEffortStreakIO('read', () => readStreak(path)) ?? null
  // The new snapshot must boot without an old streak.
  bestEffortStreakIO('remove', () => rmSync(path, { force: true }))
  let result: MachineSleepExecutionResult
  try {
    result = await execute()
  } catch (error) {
    applyStreakEvent(
      path,
      previous,
      failureEvent(error instanceof Error ? error.message : String(error), now),
    )
    throw error
  }
  const event: MachineSleepStreakEvent =
    result.status === 'kept' && result.failure
      ? failureEvent(result.error, now)
      : { kind: result.status === 'deleted' ? 'deleted' : 'keep' }
  applyStreakEvent(path, previous, event)
  return result
}

export function machineSleepFailureWarning(env: NodeJS.ProcessEnv = process.env): string | null {
  try {
    const provider = readMachineFileValue('machine.sleep.provider', env)
    if (typeof provider !== 'string' || !provider.trim()) return null
  } catch (error) {
    const message = (error instanceof Error ? error.message : String(error)).split(/\r?\n/)[0]
    return `machine sleep warning — could not read the sleep provider: ${message}`
  }
  try {
    const streak = readStreak(failurePath(env))
    if (!streak || streak.count < 3) return null
    return `machine sleep warning — ${streak.count} consecutive failures, latest at ${streak.at}: ${streak.error}`
  } catch (error) {
    return `machine sleep warning — could not read the failure streak: ${String(error)}`
  }
}
