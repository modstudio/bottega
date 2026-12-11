// concern: session heartbeat observation
/** Observes the process list using the same bounded rule as the heartbeat Stop hook. */

import { basename } from 'node:path'
import { parse } from 'shell-quote'
import { renderedBoardHeartbeatGuidance } from '../../../shared/heartbeat-guidance.ts'
import { observeBoundedSubprocess } from '../../../shared/process-identity.ts'
import { runtimeAssetPath } from '../../../shared/runtime-assets.ts'
import { installedBottegaExecutable } from '../../../shared/self-spawn.ts'

export const HEARTBEAT_PROCESS_LIST_ENV = 'BOTTEGA_HEARTBEAT_PROCESS_LIST'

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
    for (let index = 0; index < words.length - 1; index++) {
      const command = words[index]
      const argument = words[index + 1]
      if (typeof command !== 'string' || typeof argument !== 'string') continue
      if (basename(command) === 'orch-heartbeat.sh' && argument === sessionId) {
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
    const { process: observed, error } = observeBoundedSubprocess(
      'ps',
      ['ps', '-ww', '-axo', 'pid=,args='],
      { stdout: 'pipe', stderr: 'pipe' },
      2_000,
      0,
    )
    if (error) return null
    return heartbeatArmedFromProcessList(observed.stdout?.toString() ?? '', sessionId)
  } catch {
    return null
  }
}

/** The same rendered arm guidance given to the session at start and by board tools. */
export function heartbeatArmCommand(sessionId: string): string {
  return renderedBoardHeartbeatGuidance({
    session: sessionId,
    script: runtimeAssetPath('orchestrator/hooks/orch-heartbeat.sh'),
    distributionExecutable: installedBottegaExecutable(),
  })
}
