// concern: session heartbeat observation
/** Observes the process list using the same bounded rule as the heartbeat Stop hook. */

import { basename } from 'node:path'
import { parse } from 'shell-quote'
import { renderedBoardHeartbeatGuidance } from '../../../shared/heartbeat-guidance.ts'
import { runtimeAssetPath } from '../../../shared/runtime-assets.ts'
import { installedBottegaExecutable } from '../../../shared/self-spawn.ts'

export const HEARTBEAT_PROCESS_LIST_ENV = 'BOTTEGA_HEARTBEAT_PROCESS_LIST'
const PROCESS_LIST_TIMEOUT_MS = 2_000

export function heartbeatArmedFromProcessList(processList: string, sessionId: string): boolean {
  for (const line of processList.split('\n')) {
    const match = line.trim().match(/^\S+\s+(.+)$/)
    if (!match) continue
    let words: ReturnType<typeof parse>
    try {
      words = parse(match[1]!)
    } catch {
      continue
    }
    if (!words.every((word): word is string => typeof word === 'string')) continue
    for (let index = 0; index < words.length - 1; index++) {
      if (basename(words[index]!) === 'orch-heartbeat.sh' && words[index + 1] === sessionId) {
        return true
      }
    }
  }
  return false
}

export function observeHeartbeatArmed(
  sessionId: string,
  env: Record<string, string | undefined> = process.env,
): boolean | null {
  const fixture = env[HEARTBEAT_PROCESS_LIST_ENV]
  if (fixture !== undefined) return heartbeatArmedFromProcessList(fixture, sessionId)
  if (process.platform === 'win32') return null
  try {
    const observed = Bun.spawnSync(['ps', '-ww', '-axo', 'pid=,args='], {
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: PROCESS_LIST_TIMEOUT_MS,
    })
    if (observed.exitCode !== 0 || observed.exitedDueToTimeout) return null
    return heartbeatArmedFromProcessList(observed.stdout.toString(), sessionId)
  } catch {
    return null
  }
}

/** The same rendered arm guidance given to the session at start and by board tools. */
export function boardHeartbeatArmCommand(sessionId: string): string {
  return renderedBoardHeartbeatGuidance({
    session: sessionId,
    script: runtimeAssetPath('orchestrator/hooks/orch-heartbeat.sh'),
    distributionExecutable: installedBottegaExecutable(),
  })
}
