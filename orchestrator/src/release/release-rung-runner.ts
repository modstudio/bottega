// concern: release rung process
/** Streams one deploy command, bounds silence and runtime, and reaps its process group. */

import { appendFileSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { redactSecretShaped } from '../../../shared/secret-shaped.ts'
import { registerStandardRuntime } from '../runtime/runtime-registration.ts'
import {
  isHostedRelease,
  type MigrationPreparationDependencies,
  prepareHostedRelease,
} from './release-migration-preparation.ts'
import {
  nothingLeftToSignal,
  RELEASE_RUNG_STALLED_EXIT_CODE,
  type ReleaseRungStall,
  releaseRungStallVerdict,
  type StallBound,
} from './release-rung-stall.ts'

const RELEASE_RUNG_KILL_GRACE_MS = 250

type RunnerArguments = {
  command: string
  cwd: string
  logPath: string
  idleMs: number
  totalMs: number
}

type RunnerDependencies = {
  migration?: Partial<MigrationPreparationDependencies>
  spawn?: typeof Bun.spawn
  environment?: Record<string, string | undefined>
}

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
  const rendered = taggedLine(stream, redactSecretShaped(line).text)
  appendFileSync(logPath, `${rendered}\n`, { encoding: 'utf8', mode: 0o600 })
  process.stdout.write(`${rendered}\n`)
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
      if (value?.byteLength) outputAt()
      pending += decoder.decode(value, { stream: !done })
      const lines = pending.split(/\r?\n/)
      pending = lines.pop() ?? ''
      for (const line of lines) {
        writeLine(logPath, tag, line)
      }
      if (!done) return pump()
      if (pending) {
        writeLine(logPath, tag, pending)
      }
    })
  return pump()
}

export function killGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal)
  } catch (error) {
    if (!nothingLeftToSignal((error as NodeJS.ErrnoException).code)) throw error
  }
}

function removePgid(logPath: string): void {
  try {
    unlinkSync(`${logPath}.pgid`)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

async function launchReleaseCommand(
  input: RunnerArguments,
  environment: Record<string, string | undefined>,
  spawn: typeof Bun.spawn,
  parentPid: number,
  startedAt: number,
): Promise<number> {
  const child = spawn(['/bin/sh', '-lc', input.command], {
    cwd: input.cwd,
    env: environment,
    stdout: 'pipe',
    stderr: 'pipe',
    detached: true,
  })
  writeFileSync(`${input.logPath}.pgid`, `${child.pid}\n`, { encoding: 'utf8', mode: 0o600 })
  let lastOutputAt = Date.now()
  let stall: ReleaseRungStall | null = null
  let signalExit: number | null = null
  let killTimer: ReturnType<typeof setTimeout> | null = null
  const terminate = (signal: NodeJS.Signals, exit: number, bound?: StallBound): void => {
    if (stall || signalExit !== null) return
    if (bound) {
      stall = {
        bound,
        boundMs: bound === 'idle' ? input.idleMs : bound === 'total' ? input.totalMs : 0,
        idleSeconds: (Date.now() - lastOutputAt) / 1_000,
        logPath: input.logPath,
      }
    } else signalExit = exit
    killGroup(child.pid, signal)
    killTimer = setTimeout(() => killGroup(child.pid, 'SIGKILL'), RELEASE_RUNG_KILL_GRACE_MS)
  }
  const onTerm = (): void => terminate('SIGTERM', 143)
  const onInt = (): void => terminate('SIGINT', 130)
  const onHup = (): void => terminate('SIGHUP', 129)
  process.once('SIGTERM', onTerm)
  process.once('SIGINT', onInt)
  process.once('SIGHUP', onHup)
  const interval = setInterval(
    () => {
      const now = Date.now()
      if (process.ppid !== parentPid)
        terminate('SIGTERM', RELEASE_RUNG_STALLED_EXIT_CODE, 'parent-gone')
      else if (now - startedAt >= input.totalMs)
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
  const commandExit = await child.exited
  await streams
  clearInterval(interval)
  if (killTimer) clearTimeout(killTimer)
  process.off('SIGTERM', onTerm)
  process.off('SIGINT', onInt)
  process.off('SIGHUP', onHup)
  removePgid(input.logPath)
  if (stall) {
    writeLine(input.logPath, 'verdict', releaseRungStallVerdict(stall))
    return RELEASE_RUNG_STALLED_EXIT_CODE
  }
  return signalExit ?? commandExit
}

/** Run the hidden child entry, checking hosted deploys before migration and final launch. */
export async function runReleaseRung(
  argv: readonly string[],
  dependencies: RunnerDependencies = {},
): Promise<number> {
  let input: RunnerArguments
  try {
    input = runnerArguments(argv)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    return Promise.resolve(2)
  }
  mkdirSync(dirname(input.logPath), { recursive: true, mode: 0o700 })
  appendFileSync(input.logPath, '', { encoding: 'utf8', mode: 0o600 })
  const parentPid = process.ppid
  const startedAt = Date.now()
  const environment = dependencies.environment ?? process.env
  const launch = (childEnvironment: Record<string, string | undefined>) =>
    launchReleaseCommand(
      input,
      childEnvironment,
      dependencies.spawn ?? Bun.spawn,
      parentPid,
      startedAt,
    )
  if (!isHostedRelease(environment)) return launch(environment)

  let markerAware = false
  try {
    markerAware = readFileSync(join(input.cwd, 'scripts', 'deploy', 'hosted'), 'utf8').includes(
      'BOTTEGA_DEPLOY_PREPARED',
    )
  } catch {
    markerAware = false
  }
  if (!markerAware) {
    const legacyEnvironment = { ...environment }
    delete legacyEnvironment.BOTTEGA_DEPLOY_PREPARED
    writeLine(input.logPath, 'stdout', 'candidate predates BOTTEGA_DEPLOY_PREPARED; launching once')
    return launch(legacyEnvironment)
  }

  const checkEnvironment: Record<string, string | undefined> = {
    ...environment,
    BOTTEGA_DEPLOY_PREPARED: 'check',
  }
  delete checkEnvironment.BOTTEGA_RECORD_MIGRATE_URL
  const checkExit = await launch(checkEnvironment)
  if (checkExit !== 0) return checkExit

  let preparedEnvironment: Record<string, string | undefined>
  try {
    preparedEnvironment = await prepareHostedRelease(
      input.cwd,
      environment,
      (line) => writeLine(input.logPath, 'stdout', line),
      dependencies.migration,
    )
  } catch (error) {
    writeLine(input.logPath, 'stderr', error instanceof Error ? error.message : String(error))
    return 1
  }
  if (Date.now() - startedAt >= input.totalMs) {
    const stall: ReleaseRungStall = {
      bound: 'total',
      boundMs: input.totalMs,
      idleSeconds: 0,
      logPath: input.logPath,
    }
    writeLine(input.logPath, 'verdict', releaseRungStallVerdict(stall))
    return RELEASE_RUNG_STALLED_EXIT_CODE
  }
  return launch(preparedEnvironment)
}

if (import.meta.main) {
  registerStandardRuntime()
  process.exitCode = await runReleaseRung(process.argv.slice(2))
}
