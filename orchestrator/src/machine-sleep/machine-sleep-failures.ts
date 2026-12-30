// concern: machine-local sleep failure streak

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { concernStateDirectory } from '../../../shared/state-directory.ts'
import type { MachineSleepExecutionResult } from './machine-sleep-executor.ts'

const streakSchema = z.object({
  count: z.number().int().positive(),
  error: z.string(),
  at: z.string().datetime(),
})

function failurePath(env: NodeJS.ProcessEnv): string {
  return join(concernStateDirectory('orchestrator', env), 'machine-sleep-failures.json')
}

function readStreak(path: string): z.infer<typeof streakSchema> | null {
  try {
    return streakSchema.parse(JSON.parse(readFileSync(path, 'utf8')))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

function writeStreak(path: string, streak: z.infer<typeof streakSchema>): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = `${path}.${crypto.randomUUID()}.tmp`
  try {
    writeFileSync(temporary, `${JSON.stringify(streak)}\n`, { mode: 0o600 })
    renameSync(temporary, path)
  } finally {
    rmSync(temporary, { force: true })
  }
}

export async function trackMachineSleepFailures(
  execute: () => Promise<MachineSleepExecutionResult>,
  env: NodeJS.ProcessEnv = process.env,
  now: () => number = Date.now,
): Promise<MachineSleepExecutionResult> {
  const path = failurePath(env)
  const previous = readStreak(path)
  // The new snapshot must boot without an old streak.
  rmSync(path, { force: true })
  let result: MachineSleepExecutionResult | undefined
  try {
    result = await execute()
    return result
  } finally {
    if (result?.status === 'kept' && result.failure) {
      writeStreak(path, {
        count: (previous?.count ?? 0) + 1,
        error: result.error,
        at: new Date(now()).toISOString(),
      })
    } else if (result?.status !== 'deleted' && previous) {
      writeStreak(path, previous)
    }
  }
}

export function machineSleepFailureWarning(
  provider: string | number | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (typeof provider !== 'string' || !provider.trim()) return null
  try {
    const streak = readStreak(failurePath(env))
    if (!streak || streak.count < 3) return null
    return `machine sleep warning — ${streak.count} consecutive failures, latest at ${streak.at}: ${streak.error}`
  } catch (error) {
    return `machine sleep warning — could not read the failure streak: ${String(error)}`
  }
}
