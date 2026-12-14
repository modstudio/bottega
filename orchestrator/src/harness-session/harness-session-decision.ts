// concern: harness session publication decisions

import type { HarnessName } from '../../../shared/harness-name.ts'
import type { PidRecordIdentity } from '../../../shared/process-identity.ts'
import type { ProcessTreeSample } from '../resources/session-process-anchoring.ts'

export type HarnessProcessIdentity = { pid: number; startTime: string }
export type HarnessProcessFact = { pid: number; startTime: string; command: string }

export type HarnessSessionPublication = {
  identity: HarnessProcessIdentity
  session: string
  harness: HarnessName
  source: string
  published_at: string
}

export type HarnessSessionDisposition = 'reap' | 'keep' | 'unknown'
export type HarnessPidDecision =
  | { kind: 'publish'; pid: number }
  | { kind: 'refuse'; reason: string }
export type ObservedHarnessSessionPublication = HarnessSessionPublication & {
  observedIdentity: PidRecordIdentity
}

export const HARNESS_SESSION_TEMP_GRACE_MS = 60_000
const TEMPORARY_PUBLICATION =
  /^\.\d+-.+\.json\.[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp$/i
const POSIX_SHELLS = new Set(['sh', 'dash', 'bash', 'zsh', 'ksh', 'ash'])

function executableBasename(command: string): string {
  return (command.trim().split(/\s+/, 1)[0] ?? '').split('/').at(-1) ?? ''
}

function isPosixShell(command: string): boolean {
  const tokens = command.trim().split(/\s+/)
  const executable = (tokens[0] ?? '').split('/').at(-1) ?? ''
  if (POSIX_SHELLS.has(executable)) return true
  return executable === 'busybox' && executableBasename(tokens[1] ?? '') === 'sh'
}

/** Skip shell wrappers and select the nearest process that can own a harness publication. */
export function harnessPidPastShells(
  pid: number,
  processes: readonly ProcessTreeSample[] | null,
): HarnessPidDecision {
  if (!processes)
    return {
      kind: 'refuse',
      reason: 'could not establish a non-shell harness process: process table unavailable',
    }
  const byPid = new Map(processes.map((process) => [process.pid, process]))
  const visited = new Set<number>()
  let current = pid
  while (true) {
    if (visited.has(current))
      return {
        kind: 'refuse',
        reason: `could not establish a non-shell harness process: process ancestry loops at pid ${current}`,
      }
    visited.add(current)
    const process = byPid.get(current)
    if (!process)
      return {
        kind: 'refuse',
        reason: `could not establish a non-shell harness process: process ancestry leaves the table at pid ${current}`,
      }
    if (!isPosixShell(process.command)) return { kind: 'publish', pid: current }
    if (process.ppid <= 0)
      return {
        kind: 'refuse',
        reason:
          'could not establish a non-shell harness process: ancestry contains only POSIX shells',
      }
    current = process.ppid
  }
}

/** Decide how storage treats a publication after observing its process identity. */
export function harnessSessionDisposition(identity: PidRecordIdentity): HarnessSessionDisposition {
  if (identity === 'dead' || identity === 'reused') return 'reap'
  if (identity === 'live') return 'keep'
  return 'unknown'
}

/** Decide whether a directory entry is an expired staging publication. */
export function temporaryPublicationDisposition(
  name: string,
  mtimeMs: number,
  nowMs: number,
): 'reap' | 'keep' | 'ignore' {
  if (!TEMPORARY_PUBLICATION.test(name)) return 'ignore'
  return nowMs - mtimeMs > HARNESS_SESSION_TEMP_GRACE_MS ? 'reap' : 'keep'
}

/** Whether the first command token names the Claude harness executable. */
export function isClaudeHarness(process: Pick<HarnessProcessFact, 'command'>): boolean {
  const executable = process.command.trim().split(/\s+/, 1)[0] ?? ''
  return executable.split('/').at(-1) === 'claude'
}

/** Find live Claude harness processes whose pid has no publication proven live by the reaper. */
export function unpublishedHarnessProcesses(
  processes: readonly HarnessProcessFact[],
  publications: readonly Pick<ObservedHarnessSessionPublication, 'identity' | 'observedIdentity'>[],
): HarnessProcessFact[] {
  return processes
    .filter(isClaudeHarness)
    .filter(
      (process) =>
        !publications.some(
          (publication) =>
            publication.observedIdentity === 'live' &&
            publication.identity.pid === process.pid &&
            publication.identity.startTime === process.startTime,
        ),
    )
}
