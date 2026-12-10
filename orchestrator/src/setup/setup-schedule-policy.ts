// concern: setup-schedule-policy
/** Pure maintenance-schedule identities, rendering, and setup-level rulings. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  FIX_DEFECT_BACKSTOP_SECONDS,
  MONITOR_BACKSTOP_SECONDS,
  renderLaunchAgentTemplate,
} from '../../../shared/launch-agent-render.ts'
import {
  type LaunchAgentSkipFacts,
  launchAgentSkipReason,
} from '../../../shared/launch-agent-skip.ts'
import type { MachineLevel } from '../../../shared/machine-config.ts'
import {
  MAINTENANCE_SCHEDULE_LABELS,
  type MaintenanceScheduleLabel,
  type RESTART_ON_UPDATE_MAINTENANCE_LABELS,
} from '../../../shared/schedule-policy.ts'
import {
  RECORD_SYNC_PENDING_MARKER,
  recordSyncQueueDirectory,
  STATE_HOME_ENV,
} from '../../../shared/state-directory.ts'

export type ScheduleSetupFact = {
  label: MaintenanceScheduleLabel
  installed: boolean
  loaded: boolean
  definitionMatches: boolean
}

export type ScheduleGap = {
  label: ScheduleSetupFact['label']
  kind: 'missing' | 'not-loaded' | 'definition-drifted'
  fix: string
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

export type ScheduleRenderValues = {
  bottegaBin: string
  platformSlug: string
  installationRoot: string
  concernDirectory: string
  home: string
  stateHomeEnvironment: string
  stateHome: string
  hostedUrl: string
  spareStartHour: number
  spareStartMinute: number
  spareSkipReason?: string | null
  flyctl: string
  recordTunnelApp: string
  recordTunnelLocalPort: number
  recordTunnelRemotePort: number
}

const maintenanceSchedulePlaceholderBuilders = {
  __BOTTEGA_BIN__: (values: ScheduleRenderValues) => values.bottegaBin,
  __PLATFORM_SLUG__: (values: ScheduleRenderValues) => values.platformSlug,
  __INSTALL_ROOT__: (values: ScheduleRenderValues) => values.installationRoot,
  __CONCERN__: (values: ScheduleRenderValues) => values.concernDirectory,
  __HOME__: (values: ScheduleRenderValues) => values.home,
  __STATE_HOME_ENV__: (values: ScheduleRenderValues) => values.stateHomeEnvironment,
  __STATE_HOME__: (values: ScheduleRenderValues) => values.stateHome,
  __MONITOR_BACKSTOP_SECONDS__: () => String(MONITOR_BACKSTOP_SECONDS),
  __FIX_DEFECT_BACKSTOP_SECONDS__: () => String(FIX_DEFECT_BACKSTOP_SECONDS),
  __SPARE_START_HOUR__: (values: ScheduleRenderValues) => String(values.spareStartHour),
  __SPARE_START_MINUTE__: (values: ScheduleRenderValues) => String(values.spareStartMinute),
  __HUB_HOSTED_URL__: (values: ScheduleRenderValues) => values.hostedUrl,
  __FLYCTL__: (values: ScheduleRenderValues) => values.flyctl,
  __RECORD_TUNNEL_APP__: (values: ScheduleRenderValues) => values.recordTunnelApp,
  __RECORD_TUNNEL_LOCAL_PORT__: (values: ScheduleRenderValues) =>
    String(values.recordTunnelLocalPort),
  __RECORD_TUNNEL_REMOTE_PORT__: (values: ScheduleRenderValues) =>
    String(values.recordTunnelRemotePort),
  __RECORD_SYNC_QUEUE__: (values: ScheduleRenderValues) =>
    recordSyncQueueDirectory({ [STATE_HOME_ENV]: values.stateHome }),
  __RECORD_SYNC_MARKER__: () => RECORD_SYNC_PENDING_MARKER,
}

export const MAINTENANCE_SCHEDULE_PLACEHOLDERS = Object.keys(maintenanceSchedulePlaceholderBuilders)

function maintenanceSchedulePlaceholderValues(values: ScheduleRenderValues) {
  return Object.fromEntries(
    Object.entries(maintenanceSchedulePlaceholderBuilders).map(([placeholder, build]) => [
      placeholder,
      build(values),
    ]),
  )
}

export type ScheduleApplyResult = {
  label: MaintenanceScheduleLabel
  status: 'applied' | 'unchanged' | 'skipped'
  reason?: string
}

export type LongRunningScheduleRestartResult = {
  label: (typeof RESTART_ON_UPDATE_MAINTENANCE_LABELS)[number]
  status: 'restarted' | 'inactive' | 'unreachable'
  command: string
}

export type MaintenanceSchedulePlanItem = {
  label: MaintenanceScheduleLabel
  skipReason: string | null
}

/** Apply the shared skip ruling to the canonical setup label set. */
export function maintenanceSchedulePlan(
  skipFacts: LaunchAgentSkipFacts,
  values?: ScheduleRenderValues,
): MaintenanceSchedulePlanItem[] {
  return MAINTENANCE_SCHEDULE_LABELS.map((label) => ({
    label,
    skipReason:
      label === 'com.user.orch-spare' && values?.spareSkipReason
        ? values.spareSkipReason
        : launchAgentSkipReason(label, skipFacts),
  }))
}

/** Return the release-owned schedules required at this machine's setup level. */
export function requiredMaintenanceLabels(
  skipFacts: LaunchAgentSkipFacts,
  level: MachineLevel,
): MaintenanceScheduleLabel[] {
  if (level !== 'full') return []
  return scheduledMaintenanceLabels(skipFacts)
}

/** Return the maintenance labels this install runs: every label the skip ruling does not skip. */
export function scheduledMaintenanceLabels(
  skipFacts: LaunchAgentSkipFacts,
  values?: ScheduleRenderValues,
): MaintenanceScheduleLabel[] {
  return maintenanceSchedulePlan(skipFacts, values).flatMap(({ label, skipReason }) =>
    skipReason ? [] : [label],
  )
}

/** Replace the complete placeholder vocabulary shared by maintenance definitions. */
export function renderMaintenanceSchedule(template: string, values: ScheduleRenderValues): string {
  return renderLaunchAgentTemplate(template, maintenanceSchedulePlaceholderValues(values))
}
