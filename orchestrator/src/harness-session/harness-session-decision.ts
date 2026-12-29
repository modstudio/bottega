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

function commandWords(command: string): string[] {
  return Array.from(
    command.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g),
    (word) => word[1] ?? word[2] ?? word[3] ?? '',
  )
}

function executableBasename(command: string): string {
  return (commandWords(command)[0] ?? '').split('/').at(-1) ?? ''
}

function isPosixShell(command: string): boolean {
  const tokens = commandWords(command)
  const executable = executableBasename(command)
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
    if (process.pid === 1 || process.ppid <= 0)
      return {
        kind: 'refuse',
        reason: `could not establish a non-shell harness process: process ancestry reaches root at pid ${process.pid}`,
      }
    if (!isPosixShell(process.command)) return { kind: 'publish', pid: current }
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
  return executableBasename(process.command) === 'claude'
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

export const KNOWN_HARNESS_EXECUTABLES = [
  'claude',
  'codex',
  'codex-*',
  'grok',
  'goose',
  'goosed',
  'opencode',
  'gemini',
  'cursor-agent',
] as const

const interpreters = new Set(['node', 'bun', 'deno', 'python', 'python3'])
const packages = new Map([
  ['@anthropic-ai/claude-code', 'claude'],
  ['@openai/codex', 'codex'],
  ['@google/gemini-cli', 'gemini'],
  ['opencode-ai', 'opencode'],
])
const detachedMarkers = [
  'CLAUDECODE',
  'CODEX_THREAD_ID',
  'CODEX_CI',
  'GROK_AGENT',
  'GROK_SESSION_ID',
  'AGENT_SESSION_ID',
  'OPENCODE_PID',
]

function knownExecutable(name: string) {
  return KNOWN_HARNESS_EXECUTABLES.some((pattern) =>
    pattern.endsWith('*') ? name.startsWith(pattern.slice(0, -1)) : name === pattern,
  )
}

function harnessExecutable(command: string): string | undefined {
  const name = executableBasename(command).toLowerCase()
  if (knownExecutable(name)) return name
  if (!interpreters.has(name)) return undefined
  const script = commandWords(command)
    .slice(1)
    .find((arg) => !arg.startsWith('-'))
  if (!script) return undefined
  const basename = (script.split('/').at(-1) ?? '').toLowerCase().replace(/\.[^.]+$/, '')
  if (knownExecutable(basename)) return basename
  const path = `/${script.toLowerCase()}/`
  for (const [pkg, harness] of packages) {
    if (path.includes(`/${pkg}/`)) return harness
  }
}

export type HarnessAncestry =
  | { kind: 'terminal' }
  | { kind: 'claude'; ageSeconds: number | undefined }
  | { kind: 'refuse'; reason: string }

export function classifyHarnessAncestry(
  pid: number,
  processes: readonly (ProcessTreeSample & { ageSeconds?: number })[] | null,
  env: Record<string, string | undefined>,
): HarnessAncestry {
  if (!processes) return { kind: 'refuse', reason: 'process table unavailable' }
  const byPid = new Map(processes.map((process) => [process.pid, process]))
  const visited = new Set<number>()
  let current = pid
  let nearest: { name: string; ageSeconds: number | undefined } | undefined
  while (true) {
    const process = byPid.get(current)
    if (!process?.command.trim() || visited.has(current))
      return { kind: 'refuse', reason: `cannot follow process ancestry at pid ${current}` }
    visited.add(current)
    const name = nearest ? undefined : harnessExecutable(process.command)
    if (name) nearest = { name, ageSeconds: process.ageSeconds }
    if (current === 1) break
    current = process.ppid
  }
  if (nearest?.name === 'claude') return { kind: 'claude', ageSeconds: nearest.ageSeconds }
  if (nearest) return { kind: 'refuse', reason: `${nearest.name} cannot ask for SSH approval` }
  const marker = detachedMarkers.find((name) => env[name] !== undefined)
  if (marker) return { kind: 'refuse', reason: `agent marker ${marker} has no harness ancestor` }
  return { kind: 'terminal' }
}
