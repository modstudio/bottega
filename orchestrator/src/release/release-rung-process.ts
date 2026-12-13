// concern: release rung process
/** Resolves release logs and synchronously enters the bounded child rung runner. */

import { appendFileSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { refusal, renderRefusal } from '../../../shared/refusal.ts'
import { bottegaEntryArgv } from '../../../shared/self-spawn.ts'
import { concernStateDirectory } from '../../../shared/state-directory.ts'
import {
  admitReleaseMigration,
  type MigrationPreparationDependencies,
} from './release-migration-preparation.ts'
import {
  nothingLeftToSignal,
  parseReleaseRungStall,
  RELEASE_RUNG_STALLED_EXIT_CODE,
  releaseRungBounds,
  releaseRungLogFileName,
  releaseRungStalledMessage,
  releaseRungStallVerdict,
} from './release-rung-stall.ts'

const RELEASE_RUNG_PARENT_MARGIN_MS = 5_000
const RELEASE_RUNG_LOG_RETENTION_MS = 30 * 24 * 60 * 60_000

export type CommandResult = { exitCode: number; output: string }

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
  migration: Partial<MigrationPreparationDependencies>
}

const productionDependencies: ReleaseRungProcessDependencies = {
  now: () => new Date(),
  spawn: (argv, options) => Bun.spawnSync(argv, options),
  runnerArgv: () => bottegaEntryArgv('rung-runner'),
  parentMarginMs: RELEASE_RUNG_PARENT_MARGIN_MS,
  print: (line) => console.log(line),
  migration: {},
}

function releaseRungLogPath(
  project: string,
  rung: string,
  startedAt: Date,
  environment: NodeJS.ProcessEnv = process.env,
): string {
  const directory = join(concernStateDirectory('orchestrator', environment), 'release-logs')
  return join(directory, releaseRungLogFileName(project, rung, startedAt))
}

function removeFile(path: string): void {
  try {
    unlinkSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

function sweepReleaseRungLogs(directory: string, now: Date): void {
  const cutoff = now.getTime() - RELEASE_RUNG_LOG_RETENTION_MS
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isFile() || (!entry.name.endsWith('.log') && !entry.name.endsWith('.log.pgid')))
      continue
    const path = join(directory, entry.name)
    if (statSync(path).mtimeMs < cutoff) removeFile(path)
  }
}

function kill(pid: number): void {
  try {
    process.kill(pid, 'SIGKILL')
  } catch (error) {
    if (!nothingLeftToSignal((error as NodeJS.ErrnoException).code)) throw error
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
  logPath: string,
): CommandResult {
  const refusalText = renderRefusal(
    refusal('release.rung-stalled', releaseRungStalledMessage(rung, stall), {
      kind: 'command',
      argv: [PLATFORM_SLUG, 'release', 'run', project, '--rung', rung],
    }),
  )
  const recorded = refusalText
    .split('\n')
    .map((line) => `${now.toISOString()} [verdict] ${line}\n`)
    .join('')
  appendFileSync(logPath, recorded, { encoding: 'utf8', mode: 0o600 })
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
  const admission = admitReleaseMigration(input.cwd, input.environment, dependencies.migration)
  if (!admission.ok) return { exitCode: 1, output: `${admission.refusal}\n` }
  const { idleMs, totalMs } = releaseRungBounds(input)
  const logPath = releaseRungLogPath(
    input.project,
    input.rung,
    dependencies.now(),
    input.environment,
  )
  const logDirectory = dirname(logPath)
  mkdirSync(logDirectory, { recursive: true, mode: 0o700 })
  sweepReleaseRungLogs(logDirectory, dependencies.now())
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
      env: admission.environment,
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
    removeFile(`${logPath}.pgid`)
    const parentTimeoutMs = dependencies.parentTimeoutMs ?? totalMs + dependencies.parentMarginMs
    const stall = {
      bound: 'parent' as const,
      boundMs: parentTimeoutMs,
      logPath,
    }
    const verdict = `${dependencies.now().toISOString()} [verdict] ${releaseRungStallVerdict(stall)}\n`
    appendFileSync(logPath, verdict, { encoding: 'utf8', mode: 0o600 })
    output += verdict
    return stalledResult(output, stall, input.project, input.rung, dependencies.now(), logPath)
  }
  const exitCode = result.exitCode ?? -1
  const stalled = parseReleaseRungStall(output)
  if (exitCode === RELEASE_RUNG_STALLED_EXIT_CODE && stalled) {
    return stalledResult(output, stalled, input.project, input.rung, dependencies.now(), logPath)
  }
  return { exitCode, output }
}
