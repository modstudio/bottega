// concern: release rung process
/** Resolves release logs and synchronously enters the bounded child rung runner. */

import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { refusal, renderRefusal } from '../../../shared/refusal.ts'
import { bottegaEntryArgv } from '../../../shared/self-spawn.ts'
import { concernStateDirectory } from '../../../shared/state-directory.ts'
import {
  parseReleaseRungStall,
  RELEASE_RUNG_STALLED_EXIT_CODE,
  releaseRungStallVerdict,
} from './release-rung-runner.ts'

export const DEFAULT_RELEASE_RUNG_IDLE_MS = 5 * 60_000
export const DEFAULT_RELEASE_RUNG_TOTAL_MS = 20 * 60_000
const RELEASE_RUNG_PARENT_MARGIN_MS = 5_000

type CommandResult = { exitCode: number; output: string }

type SpawnRung = (
  argv: string[],
  options: Parameters<typeof Bun.spawnSync>[1],
) => ReturnType<typeof Bun.spawnSync>

export type ReleaseRungProcessDependencies = {
  now: () => Date
  spawn: SpawnRung
  runnerArgv: () => string[]
  parentMarginMs: number
  parentTimeoutMs?: number
  print: (line: string) => void
}

const productionDependencies: ReleaseRungProcessDependencies = {
  now: () => new Date(),
  spawn: (argv, options) => Bun.spawnSync(argv, options),
  runnerArgv: () => bottegaEntryArgv('rung-runner'),
  parentMarginMs: RELEASE_RUNG_PARENT_MARGIN_MS,
  print: (line) => console.log(line),
}

function safePart(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'rung'
}

export function releaseRungBounds(rung: { idleMs?: number; totalMs?: number }): {
  idleMs: number
  totalMs: number
} {
  return {
    idleMs: rung.idleMs ?? DEFAULT_RELEASE_RUNG_IDLE_MS,
    totalMs: rung.totalMs ?? DEFAULT_RELEASE_RUNG_TOTAL_MS,
  }
}

function releaseRungLogPath(
  project: string,
  rung: string,
  startedAt: Date,
  environment: NodeJS.ProcessEnv = process.env,
): string {
  const directory = join(concernStateDirectory('orchestrator', environment), 'release-logs')
  const stamp = startedAt.toISOString().replaceAll(':', '-').replace('.000Z', 'Z')
  return join(directory, `${safePart(project)}-${safePart(rung)}-${stamp}.log`)
}

function kill(pid: number): void {
  try {
    process.kill(pid, 'SIGKILL')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
  }
}

function deployProcessGroup(logPath: string): number | null {
  try {
    const value = readFileSync(`${logPath}.pgid`, 'utf8').trim()
    if (!/^\d+$/.test(value)) return null
    const pid = Number(value)
    return Number.isSafeInteger(pid) && pid > 0 ? pid : null
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

function killGroup(pid: number): void {
  kill(-pid)
}

function stalledResult(
  output: string,
  stall: NonNullable<ReturnType<typeof parseReleaseRungStall>>,
  project: string,
  rung: string,
  now: Date,
): CommandResult {
  const refusalText = renderRefusal(
    refusal(
      'release.rung-stalled',
      `release rung ${rung} stalled on its ${stall.bound} bound after ${stall.boundMs}ms; log ${stall.logPath}`,
      { kind: 'command', argv: [PLATFORM_SLUG, 'release', 'run', project, '--rung', rung] },
    ),
  )
  const recorded = refusalText
    .split('\n')
    .map((line) => `${now.toISOString()} [verdict] ${line}\n`)
    .join('')
  appendFileSync(stall.logPath, recorded, { encoding: 'utf8', mode: 0o600 })
  return { exitCode: RELEASE_RUNG_STALLED_EXIT_CODE, output: output + recorded }
}

export function runReleaseRungCommand(input: {
  command: string
  cwd: string
  project: string
  rung: string
  idleMs?: number
  totalMs?: number
  environment: Record<string, string | undefined>
  dependencies?: Partial<ReleaseRungProcessDependencies>
}): CommandResult {
  const dependencies = { ...productionDependencies, ...input.dependencies }
  const { idleMs, totalMs } = releaseRungBounds(input)
  const logPath = releaseRungLogPath(
    input.project,
    input.rung,
    dependencies.now(),
    input.environment,
  )
  mkdirSync(dirname(logPath), { recursive: true, mode: 0o700 })
  dependencies.print(`release rung ${input.rung} log: ${logPath}`)
  const result = dependencies.spawn(
    [
      ...dependencies.runnerArgv(),
      '--command',
      input.command,
      '--cwd',
      input.cwd,
      '--log',
      logPath,
      '--idle-ms',
      String(idleMs),
      '--total-ms',
      String(totalMs),
    ],
    {
      cwd: input.cwd,
      env: input.environment,
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: dependencies.parentTimeoutMs ?? totalMs + dependencies.parentMarginMs,
      killSignal: 'SIGKILL',
    },
  )
  let output = [result.stdout?.toString() ?? '', result.stderr?.toString() ?? '']
    .filter(Boolean)
    .join('')
  if (result.exitedDueToTimeout) {
    kill(result.pid)
    const deployPgid = deployProcessGroup(logPath)
    if (deployPgid) killGroup(deployPgid)
    const parentTimeoutMs = dependencies.parentTimeoutMs ?? totalMs + dependencies.parentMarginMs
    const stall = {
      bound: 'parent' as const,
      boundMs: parentTimeoutMs,
      idleSeconds: parentTimeoutMs / 1_000,
      logPath,
    }
    const verdict = `${dependencies.now().toISOString()} [verdict] ${releaseRungStallVerdict(stall)}\n`
    appendFileSync(logPath, verdict, { encoding: 'utf8', mode: 0o600 })
    output += verdict
    return stalledResult(output, stall, input.project, input.rung, dependencies.now())
  }
  const exitCode = result.exitCode ?? -1
  const stalled = parseReleaseRungStall(output)
  if (exitCode === RELEASE_RUNG_STALLED_EXIT_CODE && stalled) {
    return stalledResult(output, stalled, input.project, input.rung, dependencies.now())
  }
  return { exitCode, output }
}
