// concern: monitor-commands
/** Owns monitor invocation, notice delivery authority, reporting, and exit mapping. Must not know CLI grammar. */

import { timingSafeEqual } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from 'node:fs'
import { basename, dirname } from 'node:path'
import {
  MONITOR_CAPABILITY_PATH_ENV,
  MONITOR_CAPABILITY_TOKEN_ENV,
  type MonitorCapability,
} from '../../../shared/monitor-capability.ts'
import { observeBoundedSubprocess, pidAlive } from '../../../shared/process-identity.ts'
import { runtimeAssetPath } from '../../../shared/runtime-assets.ts'
import { callerIdentityRefusal } from '../caller-classification.ts'
import { failingCanonEvalSlugs } from '../canon/evals.ts'
import { callerIdentity, db, sessionId } from '../database/db.ts'
import {
  displayConditions,
  formatMonitorPass,
  MonitorStoreBusyError,
  monitor,
  monitorHistory,
  monitorHistoryReleasedBefore,
  monitorWorktreeReleases,
} from './monitor.ts'
import {
  claimMonitorNoticesForCommand,
  markMonitorNoticesDeliveredWithHosted,
} from './monitor-notices.ts'
import { announceStoreWriteLockCondition } from './monitor-standing-condition-announcement.ts'
import {
  formatStoreWriteLockReport,
  type StoreWriteLockReport,
  storeWriteLockReport,
} from './monitor-store-write-lock.ts'
import {
  boundedConditionDetail,
  MONITOR_HISTORY_DEFAULT_LIMIT,
  MONITOR_RAW_WINDOW_MS,
  type MonitorCondition,
  type MonitorHostLoad,
  type MonitorHostPressure,
  type MonitorNotice,
  type MonitorResult,
} from './monitor-types.ts'

const MONITOR_CAPABILITY_PS_TIMEOUT_MS = 10_000

export function formatHostLoadLine(
  hostLoad: MonitorHostLoad,
  queue: MonitorResult['runHostCapacity'],
): string {
  const held = queue.heldOn.join('+') || 'none'
  const behind = queue.waiting > 1 ? `; ${queue.waiting - 1} queued behind` : ''
  return `host: load ${hostLoad.loadavg.toFixed(2)}/${hostLoad.ncpu} cpu; pressure ${hostLoad.pressure}; swap ${Math.round(hostLoad.swapUsed / 1024 / 1024)}/${Math.round(hostLoad.swapTotal / 1024 / 1024)} MiB; ${hostLoad.liveRuns} live run(s); ${hostLoad.waitingRequests} broker request(s) waiting, oldest ${hostLoad.oldestWaitMs}ms; ${queue.waiting} run(s) waiting for host capacity, oldest ${queue.oldestWaitMs}ms, held on ${held}${behind}`
}

export function formatHostPressureLine(report: MonitorHostPressure): string {
  if (!report.available)
    return `host: process attribution unavailable${report.error ? `: ${report.error}` : ''}; sampler average ${report.averageObservationElapsedMs?.toFixed(1) ?? 'unknown'}ms wall, ${report.averageObservationCpuMs?.toFixed(1) ?? 'unknown'}ms CPU`
  const trees = report.attributions.length
    ? report.attributions
        .map(
          (item) =>
            `${item.owner}${item.project ? ` (${item.project})` : ''} ${item.cpu.toFixed(1)}% CPU/${(item.share * 100).toFixed(1)}% share`,
        )
        .join('; ')
    : 'none'
  return `host: top process trees ${trees}; sampled memory pressure ${report.memoryPressure ?? 'unknown'}; sampler average ${report.averageObservationElapsedMs?.toFixed(1) ?? 'unknown'}ms wall, ${report.averageObservationCpuMs?.toFixed(1) ?? 'unknown'}ms CPU`
}

export function formatHostAdmissionsLine(report: MonitorResult['hostAdmissions']): string {
  const loadavg = report.highestLoadavg?.toFixed(2) ?? 'none'
  const cpuBusy = report.highestCpuBusy?.toFixed(2) ?? 'none'
  const pressures = report.pressures.join(',') || 'none'
  return `host admissions (${report.windowMs}ms): ${report.admitted} admitted (${report.held} after a hold); admitting peak load ${loadavg}, CPU ${cpuBusy}; pressure ${pressures}`
}

type Options = {
  ackNotices?: string
  notices: boolean
  history: boolean
  backstop: boolean
  lockHolder: boolean
  limit: number
  json: boolean
  skipBoardRefresh: boolean
}
type Presentation = {
  log(value: string): void
  error(value: string): void
  write(value: string): Promise<void>
  setExitCode(code: number): void
}

function deliveryAuthorized(): boolean {
  const path = process.env[MONITOR_CAPABILITY_PATH_ENV],
    presented = process.env[MONITOR_CAPABILITY_TOKEN_ENV]
  if (!path || !presented || typeof process.getuid !== 'function') return false
  let fd: number | undefined
  try {
    const uid = process.getuid(),
      dir = lstatSync(dirname(path))
    if (
      !dir.isDirectory() ||
      dir.isSymbolicLink() ||
      dir.uid !== uid ||
      (dir.mode & 0o777) !== 0o700
    )
      return false
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
    const file = fstatSync(fd)
    if (!file.isFile() || file.uid !== uid || (file.mode & 0o777) !== 0o600) return false
    const capability = JSON.parse(readFileSync(fd, 'utf8')) as MonitorCapability
    if (
      !Number.isInteger(capability.pid) ||
      capability.pid < 1 ||
      typeof capability.token !== 'string'
    )
      return false
    const expected = Buffer.from(capability.token),
      actual = Buffer.from(presented)
    if (
      expected.length !== actual.length ||
      !timingSafeEqual(expected, actual) ||
      capability.pid !== process.ppid ||
      !pidAlive(capability.pid)
    )
      return false
    const { process: observed } = observeBoundedSubprocess(
      'ps',
      ['/bin/ps', '-ww', '-p', String(capability.pid), '-o', 'command='],
      {
        stdout: 'pipe',
        stderr: 'pipe',
      },
      MONITOR_CAPABILITY_PS_TIMEOUT_MS,
    )
    if (observed.exitCode !== 0) return false
    const words = String(observed.stdout ?? '')
      .trim()
      .split(/\s+/)
    let executable = words[0]
    if (/^(?:python(?:3(?:\.\d+)?)?|ba?sh|zsh|dash)$/i.test(executable ? basename(executable) : ''))
      executable = words[1]
    if (!executable) return false
    const hooks = new Set([
      runtimeAssetPath('orchestrator/hooks/orch-heartbeat.sh'),
      runtimeAssetPath('orchestrator/hooks/session-brief.py'),
    ])
    try {
      return hooks.has(realpathSync(executable))
    } catch {
      return false
    }
  } catch {
    return false
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

export async function monitorCommand(options: Options, presentation: Presentation): Promise<void> {
  if (options.lockHolder) return showLockHolder(options.json, presentation)
  if (options.ackNotices !== undefined)
    return acknowledge(options.ackNotices, options.json, presentation)
  if (options.notices) return showNotices(options.json, options.skipBoardRefresh, presentation)
  if (options.history) return showHistory(options.limit, options.json, presentation)
  await runMonitor(options, presentation)
}

async function showLockHolder(json: boolean, presentation: Presentation): Promise<void> {
  const report = await storeWriteLockReport()
  if (json) await presentation.write(`${JSON.stringify(report)}\n`)
  else await presentation.write(`${formatStoreWriteLockReport(report)}\n`)
  if (!report.supported) presentation.setExitCode(1)
}

type StoreWriteLockCondition = MonitorCondition & {
  pid: number | null
  command: string | null
  runId: string | null
  isRunSupervisor: boolean
  classification: 'free' | 'contended' | 'held'
  sampleCount: number
}

function lockCondition(
  report: Extract<StoreWriteLockReport, { supported: true }>,
): StoreWriteLockCondition {
  return {
    kind: 'store-write-lock-held',
    subject: report.store,
    since: null,
    ageMs: null,
    detail: formatStoreWriteLockReport(report),
    action: 'inspect the named process and run before retrying an orchestrator write',
    pid: report.pid,
    command: report.command,
    runId: report.runId,
    isRunSupervisor: report.isRunSupervisor,
    classification: report.classification,
    sampleCount: report.sampleCount,
  }
}

async function acknowledge(ids: string, json: boolean, presentation: Presentation): Promise<void> {
  const sid = sessionId()
  if (!sid)
    throw new Error(
      `monitor notice acknowledgement requires an identity; ${callerIdentityRefusal(callerIdentity(), 'acknowledge notices')}`,
    )
  if (!deliveryAuthorized())
    throw new Error('monitor notice acknowledgement requires a live delivery-hook capability')
  const acknowledgement = await markMonitorNoticesDeliveredWithHosted(
    sid,
    ids.split(',') as MonitorNotice['noticeId'][],
  )
  // The valid ids in the batch are acknowledged and one id the grammar refuses is
  // named in the result, instead of costing the batch. The JSON shape is the
  // declared surface both delivery hooks read; the human lines stay readable.
  if (json)
    await presentation.write(
      `${JSON.stringify({ acknowledged: acknowledgement.acknowledged, refused: acknowledgement.refused })}\n`,
    )
  else
    for (const refused of acknowledgement.refused)
      presentation.log(`notice not acknowledged: ${refused.id} (${refused.reason})`)
}

async function showNotices(
  json: boolean,
  skipBoardRefresh: boolean,
  presentation: Presentation,
): Promise<void> {
  const sid = sessionId()
  if (!sid)
    throw new Error(
      `monitor notices require an identity; ${callerIdentityRefusal(callerIdentity(), 'read monitor notices')}`,
    )
  const delivery = await claimMonitorNoticesForCommand(sid, { skipBoardRefresh })
  if (json) await presentation.write(`${JSON.stringify(delivery)}\n`)
  else {
    for (const condition of delivery.notices)
      presentation.log(
        `MONITOR ${condition.kind} ${condition.label}: ${boundedConditionDetail(condition.detail)}`,
      )
    if (delivery.warning) presentation.log(delivery.warning)
  }
}

async function showHistory(
  limit: number,
  json: boolean,
  presentation: Presentation,
): Promise<void> {
  const rows = monitorHistory(limit)
  const releases = monitorWorktreeReleases(limit)
  const releasedBefore = monitorHistoryReleasedBefore()
  if (json) await presentation.write(`${JSON.stringify({ history: rows, releases })}\n`)
  else {
    for (const row of rows)
      presentation.log(
        formatMonitorPass(
          `monitor ${row.id}  ${row.started_at}  ${row.trigger}  ${row.findings} found, ${row.errors} errors` +
            (row.host_load
              ? `  host load ${row.host_load.loadavg.toFixed(2)}/${row.host_load.ncpu}, ${row.host_load.liveRuns} live run(s)`
              : ''),
          displayConditions(row.conditions),
        ).join('\n'),
      )
    for (const release of releases)
      presentation.log(
        `released worktree  ${release.settled_at}  ${release.path}  run ${release.run}  root ${release.root_run}  ${release.state}  verb ${release.verb ?? '(unknown)'}  session ${release.session ?? '(none)'}  ${release.settled_detail ?? ''}`,
      )
    if (shouldReportReleasedMonitorHistory(rows.length, limit, releasedBefore))
      presentation.log(
        `Monitor invocations older than ${MONITOR_RAW_WINDOW_MS / 86_400_000} days are released, most recently those started through ${releasedBefore}; the newest ${MONITOR_HISTORY_DEFAULT_LIMIT} invocations are always kept.`,
      )
  }
}

export function shouldReportReleasedMonitorHistory(
  rowsReturned: number,
  limit: number,
  releasedBefore: string | null,
): boolean {
  return releasedBefore !== null && rowsReturned < limit
}

async function monitorResultOrReport(
  options: Options,
  presentation: Presentation,
): Promise<Awaited<ReturnType<typeof monitor>> | null> {
  try {
    return await monitor(options.backstop ? 'backstop' : 'invoked')
  } catch (error) {
    if (!(error instanceof MonitorStoreBusyError)) throw error
    const report = await storeWriteLockReport()
    if (!report.supported) {
      presentation.error(`${error.message}; ${formatStoreWriteLockReport(report)}`)
      presentation.setExitCode(1)
      return null
    }
    const condition = lockCondition(report)
    try {
      await announceStoreWriteLockCondition(db(), condition, Date.now())
    } catch {
      // A store-busy fallback remains reportable when even the read path is unavailable.
    }
    if (options.json) await presentation.write(`${JSON.stringify({ conditions: [condition] })}\n`)
    else await presentation.write(`${formatStoreWriteLockReport(report)}\n`)
    presentation.setExitCode(2)
    return null
  }
}

async function runMonitor(options: Options, presentation: Presentation): Promise<void> {
  const result = await monitorResultOrReport(options, presentation)
  if (!result) return
  if (options.json) await presentation.write(`${JSON.stringify(result)}\n`)
  else {
    const lines = monitorPassLines(result, failingCanonEvalSlugs())
    if (result.conditions.length || result.errors.length)
      for (const error of result.errors) presentation.error(`  observation failed: ${error}`)
    await presentation.write(`${lines.join('\n')}\n`)
  }
  if (result.errors.length) presentation.setExitCode(1)
  else if (result.conditions.length) presentation.setExitCode(2)
}

export function monitorPassLines(result: MonitorResult, failingSlugs: readonly string[]): string[] {
  const lines = [
    formatHostLoadLine(result.hostLoad, result.runHostCapacity),
    formatHostAdmissionsLine(result.hostAdmissions),
    formatHostPressureLine(result.hostPressure),
    `canon: ${result.canon.findings} stale references in ${result.canon.docs} docs`,
  ]
  if (failingSlugs.length)
    lines.push(`canon evals: ${failingSlugs.length} failing (${failingSlugs.join(', ')})`)
  for (const reason of result.notApplicable) lines.push(`not applicable: ${reason}`)
  if (result.conditions.length || result.errors.length)
    lines.push(
      ...formatMonitorPass(
        `monitor ${result.id}: ${result.conditions.length} condition(s), ${result.errors.length} observation error(s)`,
        result.conditions,
      ),
    )
  return lines
}
