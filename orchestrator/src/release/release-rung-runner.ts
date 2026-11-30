// concern: release rung process
/** Streams one deploy command, bounds silence and runtime, and reaps its process group. */

import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { refusal, renderRefusal } from '../../../shared/refusal.ts'

export const RELEASE_RUNG_STALLED_EXIT_CODE = 124
export const RELEASE_RUNG_STALLED_REFUSAL_CODE = 'release.rung-stalled'
const RELEASE_RUNG_KILL_GRACE_MS = 250

type RunnerArguments = {
  command: string
  cwd: string
  logPath: string
  idleMs: number
  totalMs: number
}

type StallBound = 'idle' | 'total' | 'parent'

export type ReleaseRungStall = {
  bound: StallBound
  boundMs: number
  idleSeconds: number
  logPath: string
}

const STALL_PREFIX = 'release rung stalled:'

function positiveInteger(value: string | undefined, flag: string): number {
  if (
    !value ||
    !/^\d+$/.test(value) ||
    Number(value) <= 0 ||
    !Number.isSafeInteger(Number(value))
  ) {
    throw new Error(`${flag} must be a positive integer in milliseconds`)
  }
  return Number(value)
}

function runnerArguments(argv: readonly string[]): RunnerArguments {
  const values = new Map<string, string>()
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index]
    const value = argv[index + 1]
    if (
      !flag ||
      !value ||
      !['--command', '--cwd', '--log', '--idle-ms', '--total-ms'].includes(flag)
    ) {
      throw new Error(
        'usage: __rung-runner --command <command> --cwd <directory> --log <path> --idle-ms <milliseconds> --total-ms <milliseconds>',
      )
    }
    if (values.has(flag)) throw new Error(`${flag} may be supplied only once`)
    values.set(flag, value)
  }
  const command = values.get('--command')
  const cwd = values.get('--cwd')
  const logPath = values.get('--log')
  if (!command || !cwd || !logPath || values.size !== 5) {
    throw new Error(
      'usage: __rung-runner --command <command> --cwd <directory> --log <path> --idle-ms <milliseconds> --total-ms <milliseconds>',
    )
  }
  return {
    command,
    cwd,
    logPath,
    idleMs: positiveInteger(values.get('--idle-ms'), '--idle-ms'),
    totalMs: positiveInteger(values.get('--total-ms'), '--total-ms'),
  }
}

function taggedLine(stream: 'stdout' | 'stderr' | 'verdict', line: string): string {
  return `${new Date().toISOString()} [${stream}] ${line}`
}

function writeLine(logPath: string, stream: 'stdout' | 'stderr' | 'verdict', line: string): void {
  const rendered = taggedLine(stream, line)
  appendFileSync(logPath, `${rendered}\n`, { encoding: 'utf8', mode: 0o600 })
  process.stdout.write(`${rendered}\n`)
}

export function releaseRungStallVerdict(stall: ReleaseRungStall): string {
  return renderRefusal(
    refusal(
      RELEASE_RUNG_STALLED_REFUSAL_CODE,
      `${STALL_PREFIX} bound=${stall.bound} valueMs=${stall.boundMs} idleSeconds=${stall.idleSeconds.toFixed(3)} log=${stall.logPath}`,
    ),
  ).replaceAll('\n', '; ')
}

export function parseReleaseRungStall(output: string): ReleaseRungStall | null {
  const escaped = STALL_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = output.match(
    new RegExp(
      `${escaped} bound=(idle|total|parent) valueMs=(\\d+) idleSeconds=(\\d+(?:\\.\\d+)?) log=(.+); refusal: ${RELEASE_RUNG_STALLED_REFUSAL_CODE.replace('.', '\\.')}(?:\\s|$)`,
    ),
  )
  if (!match) return null
  return {
    bound: match[1] as StallBound,
    boundMs: Number(match[2]),
    idleSeconds: Number(match[3]),
    logPath: match[4]!,
  }
}

function streamLines(
  stream: ReadableStream<Uint8Array>,
  tag: 'stdout' | 'stderr',
  logPath: string,
  outputAt: () => void,
): Promise<void> {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let pending = ''
  const pump = (): Promise<void> =>
    reader.read().then(({ done, value }) => {
      pending += decoder.decode(value, { stream: !done })
      const lines = pending.split(/\r?\n/)
      pending = lines.pop() ?? ''
      for (const line of lines) {
        outputAt()
        writeLine(logPath, tag, line)
      }
      if (!done) return pump()
      if (pending) {
        outputAt()
        writeLine(logPath, tag, pending)
      }
    })
  return pump()
}

function killGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
  }
}

/** Run the hidden child entry without making any release caller asynchronous. */
export function runReleaseRung(argv: readonly string[]): Promise<number> {
  let input: RunnerArguments
  try {
    input = runnerArguments(argv)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    return Promise.resolve(2)
  }
  mkdirSync(dirname(input.logPath), { recursive: true, mode: 0o700 })
  appendFileSync(input.logPath, '', { encoding: 'utf8', mode: 0o600 })
  const child = Bun.spawn(['/bin/sh', '-lc', input.command], {
    cwd: input.cwd,
    env: process.env,
    stdout: 'pipe',
    stderr: 'pipe',
    detached: true,
  })
  const startedAt = Date.now()
  let lastOutputAt = startedAt
  let stall: ReleaseRungStall | null = null
  let signalExit: number | null = null
  let killTimer: ReturnType<typeof setTimeout> | null = null

  const terminate = (signal: NodeJS.Signals, exit: number, bound?: 'idle' | 'total'): void => {
    if (stall || signalExit !== null) return
    if (bound) {
      stall = {
        bound,
        boundMs: bound === 'idle' ? input.idleMs : input.totalMs,
        idleSeconds: (Date.now() - lastOutputAt) / 1_000,
        logPath: input.logPath,
      }
    } else signalExit = exit
    killGroup(child.pid, signal)
    killTimer = setTimeout(() => killGroup(child.pid, 'SIGKILL'), RELEASE_RUNG_KILL_GRACE_MS)
  }
  const onTerm = (): void => terminate('SIGTERM', 143)
  const onInt = (): void => terminate('SIGINT', 130)
  process.once('SIGTERM', onTerm)
  process.once('SIGINT', onInt)
  const interval = setInterval(
    () => {
      const now = Date.now()
      if (now - startedAt >= input.totalMs)
        terminate('SIGTERM', RELEASE_RUNG_STALLED_EXIT_CODE, 'total')
      else if (now - lastOutputAt >= input.idleMs)
        terminate('SIGTERM', RELEASE_RUNG_STALLED_EXIT_CODE, 'idle')
    },
    Math.max(5, Math.min(100, Math.floor(Math.min(input.idleMs, input.totalMs) / 10))),
  )
  const outputAt = (): void => {
    lastOutputAt = Date.now()
  }
  const streams = Promise.all([
    streamLines(child.stdout, 'stdout', input.logPath, outputAt),
    streamLines(child.stderr, 'stderr', input.logPath, outputAt),
  ])
  return child.exited.then((commandExit) =>
    streams.then(() => {
      clearInterval(interval)
      if (killTimer) clearTimeout(killTimer)
      process.off('SIGTERM', onTerm)
      process.off('SIGINT', onInt)
      if (stall) {
        writeLine(input.logPath, 'verdict', releaseRungStallVerdict(stall))
        return RELEASE_RUNG_STALLED_EXIT_CODE
      }
      return signalExit ?? commandExit
    }),
  )
}

if (import.meta.main) process.exitCode = await runReleaseRung(process.argv.slice(2))
