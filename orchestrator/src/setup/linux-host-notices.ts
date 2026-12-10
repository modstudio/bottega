// concern: linux-host-notices
/** Decides Linux host notices and schedule gaps shared by setup and doctor. Pure: no host reads. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { InstallationKind } from '../../../shared/install-root.ts'
import type { MachineLevel } from '../../../shared/machine-config.ts'
import { RECORD_TUNNEL_SCHEDULE_LABEL } from '../../../shared/schedule-policy.ts'
import type { SetupNotice } from './setup-notice-types.ts'
import type { ScheduleSetupFact } from './setup-schedule-policy.ts'
import { wslSystemdRemedy } from './wsl-systemd-remedy.ts'

export type LinuxHostFacts = {
  platform: NodeJS.Platform
  wsl: boolean
  installationKind: InstallationKind | null
  machineLevel: MachineLevel | null
  schedules: ScheduleSetupFact[] | null
  scheduleManager: boolean | null
  scheduleLinger: boolean | null
  scheduleUser: string | null
}

export type ScheduleGap = {
  label: ScheduleSetupFact['label']
  kind: 'missing' | 'not-loaded' | 'definition-drifted'
  fix: string
}

function schedulesRequired(facts: LinuxHostFacts): boolean {
  return (
    (facts.schedules ?? []).some(({ installed }) => installed) ||
    facts.machineLevel === 'full' ||
    facts.machineLevel === null
  )
}

function systemdLingerMessage(schedules: ScheduleSetupFact[]): string {
  return schedules.some(
    ({ label, installed }) => label === RECORD_TUNNEL_SCHEDULE_LABEL && installed,
  )
    ? 'systemd user timers and the record tunnel stop at logout because linger is off'
    : 'systemd user timers stop at logout because linger is off'
}

export function linuxHostNotices(facts: LinuxHostFacts): SetupNotice[] {
  if (facts.installationKind !== 'distribution' || facts.platform !== 'linux') return []
  const required = schedulesRequired(facts)
  const fix = required
    ? wslSystemdRemedy({
        os: { wsl: facts.wsl },
        scheduleManager: facts.scheduleManager,
      })
    : null
  const notices: SetupNotice[] = fix
    ? [{ message: 'systemd user manager is unavailable in WSL', fix, blocking: false }]
    : []
  if (facts.scheduleLinger === false && required) {
    notices.push({
      message: systemdLingerMessage(facts.schedules ?? []),
      fix: `loginctl enable-linger ${facts.scheduleUser ?? '<user>'}`,
      blocking: false,
    })
  }
  return notices
}

export function scheduleGaps(schedules: ScheduleSetupFact[] | null): ScheduleGap[] {
  if (schedules === null) return []
  return schedules.flatMap((schedule) => {
    const gaps: ScheduleGap[] = []
    if (!schedule.installed)
      gaps.push({
        label: schedule.label,
        kind: 'missing',
        fix: `${PLATFORM_SLUG} machine setup apply`,
      })
    if (!schedule.loaded)
      gaps.push({
        label: schedule.label,
        kind: 'not-loaded',
        fix: `${PLATFORM_SLUG} machine setup apply`,
      })
    if (!schedule.definitionMatches)
      gaps.push({
        label: schedule.label,
        kind: 'definition-drifted',
        fix: `${PLATFORM_SLUG} machine setup apply`,
      })
    return gaps
  })
}
