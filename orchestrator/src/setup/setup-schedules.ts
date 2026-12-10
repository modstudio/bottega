import { startBoundedSync } from '../../../shared/bounded-process.ts'
// concern: setup-schedules
/** Renders and installs the worker-capable distribution's scheduled maintenance agents. */

import { existsSync, readFileSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { readInstallAsset } from '../../../shared/embedded-assets.ts'
import { installationIdentity } from '../../../shared/install-root.ts'
import { launchAgentLoaded } from '../../../shared/launch-agent-liveness.ts'
import type { LaunchAgentSkipFacts } from '../../../shared/launch-agent-skip.ts'
import {
  LAUNCHD_TEMPLATE_PATHS,
  MACHINE_SLEEP_SCHEDULE_LABEL,
  type MaintenanceScheduleLabel,
  RESTART_ON_UPDATE_MAINTENANCE_LABELS,
  RETIRED_LAUNCHD_SCHEDULE_LABELS,
} from '../../../shared/schedule-policy.ts'
import { recordSyncQueueDirectory, STATE_HOME_ENV } from '../../../shared/state-directory.ts'
import { plistStandardOutPath } from './launchd-owners.ts'
import {
  type LongRunningScheduleRestartResult,
  maintenanceSchedulePlan,
  renderMaintenanceSchedule,
  type ScheduleApplyResult,
  type ScheduleRenderValues,
  type ScheduleSetupFact,
  scheduledMaintenanceLabels,
} from './setup-schedule-policy.ts'
import { decideSkippedScheduleRemoval } from './setup-schedule-removal.ts'

function renderedSchedule(label: MaintenanceScheduleLabel, values: ScheduleRenderValues): string {
  const identity = installationIdentity(import.meta.dir, {})
  const relative = LAUNCHD_TEMPLATE_PATHS[label]
  return renderMaintenanceSchedule(
    readInstallAsset(relative, join(identity.root, relative)),
    values,
  )
}

function launchctlPath(): string | null {
  return Bun.which('launchctl')
}

function launchctlLoaded(launchctl: string, uid: number, label: string): boolean {
  return (
    startBoundedSync([launchctl, 'print', `gui/${uid}/${label}`], { budget: 'process-table' })
      .exitCode === 0
  )
}

function runLaunchctl(argv: string[]): void {
  const result = startBoundedSync(argv, { budget: 'process-table' })
  if (result.exitCode === 0) return
  const detail = `${result.stdout.toString()}${result.stderr.toString()}`.trim()
  throw new Error(`${argv.join(' ')} failed${detail ? `: ${detail}` : ''}; run ${argv.join(' ')}`)
}

/** Signal loaded long-running launch agents so KeepAlive respawns the installed binary. */
export function restartLongRunningLaunchdSchedules(
  deps: {
    loaded?: (label: string) => boolean | null
    run?: (argv: string[]) => void
    launchctl?: string
    uid?: number
  } = {},
): LongRunningScheduleRestartResult[] {
  const launchctl = deps.launchctl ?? launchctlPath() ?? 'launchctl'
  const uid = deps.uid ?? process.getuid?.()
  return RESTART_ON_UPDATE_MAINTENANCE_LABELS.map((label) => {
    const command = `${launchctl} kill SIGTERM gui/${uid ?? '<uid>'}/${label}`
    const state = (deps.loaded ?? launchAgentLoaded)(label)
    if (state === null || uid === undefined) return { label, status: 'unreachable', command }
    if (!state) return { label, status: 'inactive', command }
    const argv = [launchctl, 'kill', 'SIGTERM', `gui/${uid}/${label}`]
    ;(deps.run ?? runLaunchctl)(argv)
    return { label, status: 'restarted', command }
  })
}

/** Gather the two facts the pure setup planner needs for each release-owned schedule. */
export function gatherLaunchdScheduleSetupFacts(
  values: ScheduleRenderValues,
  skipFacts: LaunchAgentSkipFacts,
): ScheduleSetupFact[] {
  const launchctl = launchctlPath()
  const uid = process.getuid?.()
  return scheduledMaintenanceLabels(skipFacts, values).flatMap((label) => {
    const target = join(values.home, 'Library', 'LaunchAgents', `${label}.plist`)
    const expected = renderedSchedule(label, values)
    const installed = existsSync(target)
    return [
      {
        label,
        installed,
        loaded: launchctl !== null && uid !== undefined && launchctlLoaded(launchctl, uid, label),
        definitionMatches: installed && readFileSync(target, 'utf8') === expected,
      },
    ]
  })
}

/** List retired launchd schedules whose plist is still installed. */
export function gatherInstalledRetiredLaunchdScheduleLabels(home: string): string[] {
  const agents = join(home, 'Library', 'LaunchAgents')
  return RETIRED_LAUNCHD_SCHEDULE_LABELS.filter((label) =>
    existsSync(join(agents, `${label}.plist`)),
  )
}

async function waitUntilUnloaded(launchctl: string, uid: number, label: string): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (!launchctlLoaded(launchctl, uid, label)) return
    await Bun.sleep(250)
  }
  throw new Error(`launchctl did not unload ${label}`)
}

async function bootstrapWithRetry(launchctl: string, uid: number, target: string): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const result = startBoundedSync([launchctl, 'bootstrap', `gui/${uid}`, target], {
      budget: 'process-table',
    })
    if (result.exitCode === 0) return
    if (attempt === 19) {
      const detail = `${result.stdout.toString()}${result.stderr.toString()}`.trim()
      throw new Error(`launchctl could not bootstrap ${target}${detail ? `: ${detail}` : ''}`)
    }
    await Bun.sleep(250)
  }
}

async function removeSkippedLaunchdSchedule(
  label: string,
  skipReason: string,
  launchctl: string,
  uid: number,
  agents: string,
): Promise<void> {
  const target = join(agents, `${label}.plist`)
  const retired = RETIRED_LAUNCHD_SCHEDULE_LABELS.some((candidate) => candidate === label)
  const ownsRemoval = label === MACHINE_SLEEP_SCHEDULE_LABEL || retired
  const loaded = ownsRemoval && launchctlLoaded(launchctl, uid, label)
  const decision = decideSkippedScheduleRemoval(skipReason, {
    retired,
    activationUnits: ownsRemoval ? [{ name: label, enabled: false, active: loaded }] : [],
    installedUnits: ownsRemoval && existsSync(target) ? [target] : [],
  })
  if (decision.disableUnits.includes(label)) {
    startBoundedSync([launchctl, 'bootout', `gui/${uid}/${label}`], {
      budget: 'process-table',
    })
    await waitUntilUnloaded(launchctl, uid, label)
  }
  for (const installed of decision.removeUnits) await rm(installed, { force: true })
}

/** Install the release-owned schedules through launchctl, preserving per-label skip rulings. */
export async function applyLaunchdMaintenanceSchedules(
  values: ScheduleRenderValues,
  skipFacts: LaunchAgentSkipFacts,
): Promise<ScheduleApplyResult[]> {
  const launchctl = launchctlPath()
  const uid = process.getuid?.()
  if (!launchctl || uid === undefined) throw new Error('launchctl is unavailable')
  const agents = join(values.home, 'Library', 'LaunchAgents')
  await mkdir(agents, { recursive: true })
  await mkdir(recordSyncQueueDirectory({ [STATE_HOME_ENV]: values.stateHome }), { recursive: true })
  const results: ScheduleApplyResult[] = []
  for (const label of RETIRED_LAUNCHD_SCHEDULE_LABELS) {
    await removeSkippedLaunchdSchedule(
      label,
      'not installed by this release',
      launchctl,
      uid,
      agents,
    )
  }
  for (const item of maintenanceSchedulePlan(skipFacts, values)) {
    if (item.skipReason) {
      await removeSkippedLaunchdSchedule(item.label, item.skipReason, launchctl, uid, agents)
      results.push({ label: item.label, status: 'skipped', reason: item.skipReason })
      continue
    }
    results.push(await applyMaintenanceSchedule(item.label, launchctl, uid, agents, values))
  }
  return results
}

async function applyMaintenanceSchedule(
  label: MaintenanceScheduleLabel,
  launchctl: string,
  uid: number,
  agents: string,
  values: ScheduleRenderValues,
): Promise<ScheduleApplyResult> {
  const rendered = renderedSchedule(label, values)
  const target = join(agents, `${label}.plist`)
  const logPath = plistStandardOutPath(rendered)
  if (!logPath) throw new Error(`${label} template has no StandardOutPath`)
  await mkdir(dirname(logPath), { recursive: true })
  let current: string | null = null
  try {
    current = await readFile(target, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const loaded = launchctlLoaded(launchctl, uid, label)
  if (current === rendered && loaded) return { label, status: 'unchanged' }
  if (loaded) {
    startBoundedSync([launchctl, 'bootout', `gui/${uid}/${label}`], { budget: 'process-table' })
    await waitUntilUnloaded(launchctl, uid, label)
  }
  await rm(target, { force: true })
  await writeFile(target, rendered, 'utf8')
  await bootstrapWithRetry(launchctl, uid, target)
  return { label, status: 'applied' }
}
