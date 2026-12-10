// concern: setup-schedule-runtime
/** Routes maintenance schedule facts and application to the host platform adapter. */

import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { ConfigEnvironment } from '../../../shared/config-directory.ts'
import { runningInstallationIdentity } from '../../../shared/install-root.ts'
import { gatherLaunchAgentSkipFacts } from '../../../shared/launch-agent-skip.ts'
import { readMachineValue } from '../../../shared/machine-config.ts'
import { runtimeOpsDirectory } from '../../../shared/runtime-assets.ts'
import { schedulePlatformSupported } from '../../../shared/schedule-policy.ts'
import {
  resolveStateRoot,
  STATE_HOME_ENV,
  type StateEnvironment,
} from '../../../shared/state-directory.ts'
import { projects } from '../project/projects.ts'
import { minutesOfDay } from '../spare/spare-decisions.ts'
import type {
  LongRunningScheduleRestartResult,
  ScheduleApplyResult,
  ScheduleRenderValues,
  ScheduleSetupFact,
} from './setup-schedule-policy.ts'
import {
  applyLaunchdMaintenanceSchedules,
  gatherInstalledRetiredLaunchdScheduleLabels,
  gatherLaunchdScheduleSetupFacts,
  restartLongRunningLaunchdSchedules,
} from './setup-schedules.ts'
import {
  applySystemdMaintenanceSchedules,
  gatherScheduleLingerFact as gatherSystemdScheduleLingerFact,
  gatherSystemdScheduleSetupFacts,
  gatherScheduleUserFact as gatherSystemdScheduleUserFact,
  restartLongRunningSystemdSchedules,
  systemdUserManagerAvailable,
} from './setup-systemd-schedules.ts'

export type { LongRunningScheduleRestartResult } from './setup-schedule-policy.ts'

export function scheduleUserManagerAvailable(platform: NodeJS.Platform): boolean {
  return platform === 'linux' ? systemdUserManagerAvailable() : true
}

export function spareStartRenderValues(
  value: string,
): Pick<ScheduleRenderValues, 'spareStartHour' | 'spareStartMinute' | 'spareSkipReason'> {
  try {
    const minutes = minutesOfDay(value)
    return {
      spareStartHour: Math.floor(minutes / 60),
      spareStartMinute: minutes % 60,
      spareSkipReason: null,
    }
  } catch {
    return {
      spareStartHour: 0,
      spareStartMinute: 0,
      spareSkipReason: `spare.start_time is not HH:MM — run ${PLATFORM_SLUG} machine config set spare.start_time HH:MM`,
    }
  }
}

/** Resolve the ops concern containing the shipped docker-prune runtime assets. */
export function scheduleConcernDirectory(environment: StateEnvironment = process.env): string {
  return runtimeOpsDirectory(environment)
}

export function scheduleValues(
  environment: ConfigEnvironment = process.env,
): ScheduleRenderValues {
  const identity = runningInstallationIdentity(import.meta.dir, environment)
  const spareStart = spareStartRenderValues(readMachineValue('spare.start_time', environment))
  return {
    bottegaBin: process.execPath,
    platformSlug: PLATFORM_SLUG,
    installationRoot: identity.root,
    concernDirectory: scheduleConcernDirectory(),
    home: homedir(),
    stateHomeEnvironment: STATE_HOME_ENV,
    stateHome: resolveStateRoot(environment),
    hostedUrl: readMachineValue('hub.url', environment),
    ...spareStart,
    flyctl: Bun.which('flyctl') ?? '',
    recordTunnelApp: readMachineValue('record.tunnel_app', environment),
    recordTunnelLocalPort: readMachineValue('record.tunnel_local_port', environment),
    recordTunnelRemotePort: readMachineValue('record.tunnel_remote_port', environment),
  }
}

function scheduleSkipFacts() {
  const registered = projects()
  const managed = registered.filter((project) => project.settings.managedContext === true)
  return gatherLaunchAgentSkipFacts(
    {
      registered: managed.length,
      unavailable: managed.filter((project) => !existsSync(project.path)).length,
      canonMirrorKeyConfigured: managed.some((project) =>
        Boolean(project.settings.canonMirrorKey?.trim()),
      ),
    },
    registered.some((project) => project.name === PLATFORM_SLUG),
  )
}

export function gatherScheduleSetupFacts(): ScheduleSetupFact[] {
  if (!schedulePlatformSupported(process.platform)) return []
  const values = scheduleValues()
  switch (process.platform) {
    case 'darwin':
      return gatherLaunchdScheduleSetupFacts(values, scheduleSkipFacts())
    case 'linux':
      return gatherSystemdScheduleSetupFacts(values, scheduleSkipFacts())
    default:
      throw new Error(`maintenance schedule adapter missing for ${process.platform}`)
  }
}

export function gatherInstalledRetiredScheduleLabels(): string[] {
  return process.platform === 'darwin' ? gatherInstalledRetiredLaunchdScheduleLabels(homedir()) : []
}

export async function applyMaintenanceSchedules(): Promise<ScheduleApplyResult[]> {
  if (!schedulePlatformSupported(process.platform)) return []
  const values = scheduleValues()
  switch (process.platform) {
    case 'darwin':
      return applyLaunchdMaintenanceSchedules(values, scheduleSkipFacts())
    case 'linux':
      return applySystemdMaintenanceSchedules(values, scheduleSkipFacts())
    default:
      throw new Error(`maintenance schedule adapter missing for ${process.platform}`)
  }
}

/** Restart active long-running maintenance services through the current platform adapter. */
export function restartLongRunningMaintenanceSchedules(): LongRunningScheduleRestartResult[] {
  switch (process.platform) {
    case 'darwin':
      return restartLongRunningLaunchdSchedules()
    case 'linux':
      return restartLongRunningSystemdSchedules()
    default:
      return []
  }
}

export function gatherScheduleLingerFact(): boolean | null {
  return process.platform === 'linux' ? gatherSystemdScheduleLingerFact() : null
}

export function gatherScheduleUserFact(): string | null {
  return process.platform === 'linux' ? gatherSystemdScheduleUserFact() : null
}
