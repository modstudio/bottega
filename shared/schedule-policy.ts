// concern: schedule-policy
/** Pure schedule identities and installation expectations shared across concerns. */

export const COLLECT_SCHEDULE_LABEL = 'com.user.hub-collect' as const
export const RECORD_TUNNEL_SCHEDULE_LABEL = 'com.user.record-tunnel' as const
export const BOARD_WATCH_SCHEDULE_LABEL = 'com.user.orch-board-watch' as const
export const MACHINE_SLEEP_SCHEDULE_LABEL = 'com.user.machine-sleep' as const
const DOCKER_PRUNE_SCHEDULE_LABEL = 'com.user.docker-prune' as const
export const RETIRED_LAUNCHD_SCHEDULE_LABELS = ['com.user.local-model-tunnel'] as const

export const MAINTENANCE_SCHEDULE_LABELS = [
  'com.user.orch-sweep',
  'com.user.orch-monitor',
  'com.user.orch-load-sample',
  'com.user.orch-fix-defect',
  'com.user.orch-spare',
  DOCKER_PRUNE_SCHEDULE_LABEL,
  'com.user.orch-canon-eval',
  'com.user.orch-canon-audit',
  'com.user.orch-canon-mirror',
  'com.user.hub-note-maintenance',
  'com.user.orch-record-sync',
  RECORD_TUNNEL_SCHEDULE_LABEL,
  BOARD_WATCH_SCHEDULE_LABEL,
  COLLECT_SCHEDULE_LABEL,
  MACHINE_SLEEP_SCHEDULE_LABEL,
] as const

export type MaintenanceScheduleLabel = (typeof MAINTENANCE_SCHEDULE_LABELS)[number]

export const RESTART_ON_UPDATE_MAINTENANCE_LABELS = [
  COLLECT_SCHEDULE_LABEL,
] as const satisfies readonly MaintenanceScheduleLabel[]

export const LAUNCHD_TEMPLATE_PATHS: Record<MaintenanceScheduleLabel, string> = {
  'com.user.orch-sweep': 'ops/launchd/com.user.orch-sweep.plist.template',
  'com.user.orch-monitor': 'ops/launchd/com.user.orch-monitor.plist.template',
  'com.user.orch-load-sample': 'ops/launchd/com.user.orch-load-sample.plist.template',
  'com.user.orch-fix-defect': 'ops/launchd/com.user.orch-fix-defect.plist.template',
  'com.user.orch-spare': 'ops/launchd/com.user.orch-spare.plist.template',
  [DOCKER_PRUNE_SCHEDULE_LABEL]: 'ops/launchd/com.user.docker-prune.plist.template',
  'com.user.orch-canon-eval': 'ops/launchd/com.user.orch-canon-eval.plist.template',
  'com.user.orch-canon-audit': 'ops/launchd/com.user.orch-canon-audit.plist.template',
  'com.user.orch-canon-mirror': 'ops/launchd/com.user.orch-canon-mirror.plist.template',
  'com.user.hub-note-maintenance': 'ops/launchd/com.user.hub-note-maintenance.plist.template',
  'com.user.orch-record-sync': 'ops/launchd/com.user.orch-record-sync.plist.template',
  [BOARD_WATCH_SCHEDULE_LABEL]: 'ops/launchd/com.user.orch-board-watch.plist.template',
  [RECORD_TUNNEL_SCHEDULE_LABEL]: 'ops/launchd/com.user.record-tunnel.plist.template',
  [COLLECT_SCHEDULE_LABEL]: 'hub/launchd/com.user.hub-collect.plist.template',
  [MACHINE_SLEEP_SCHEDULE_LABEL]: 'ops/launchd/com.user.machine-sleep.plist.template',
}

export const LAUNCHD_ONLY_LABELS: Record<string, string> = {
  'com.user.brew-auto-upgrade': 'macOS tooling',
  'com.user.projects-morning-refresh': 'macOS tooling',
  'com.user.hub-serve': 'macOS tooling',
}

export const SYSTEMD_TEMPLATE_DIRECTORY = 'ops/systemd'
export const SYSTEMD_UNIT_SUFFIXES = ['.service', '.timer', '.path'] as const
const SYSTEMD_ACTIVATION_UNIT_SUFFIXES = ['.timer', '.path'] as const

export const SYSTEMD_UNITS: Record<MaintenanceScheduleLabel, readonly string[]> = {
  'com.user.orch-sweep': ['orch-sweep.service', 'orch-sweep.timer'],
  'com.user.orch-monitor': ['orch-monitor.service', 'orch-monitor.timer'],
  'com.user.orch-load-sample': ['orch-load-sample.service', 'orch-load-sample.timer'],
  'com.user.orch-fix-defect': ['orch-fix-defect.service', 'orch-fix-defect.timer'],
  'com.user.orch-spare': ['orch-spare.service', 'orch-spare.timer'],
  [DOCKER_PRUNE_SCHEDULE_LABEL]: ['orch-docker-prune.service', 'orch-docker-prune.timer'],
  'com.user.orch-canon-eval': ['orch-canon-eval.service', 'orch-canon-eval.timer'],
  'com.user.orch-canon-audit': ['orch-canon-audit.service', 'orch-canon-audit.timer'],
  'com.user.orch-canon-mirror': ['orch-canon-mirror.service', 'orch-canon-mirror.timer'],
  'com.user.hub-note-maintenance': ['hub-note-maintenance.service', 'hub-note-maintenance.timer'],
  'com.user.orch-record-sync': [
    'orch-record-sync.service',
    'orch-record-sync.timer',
    'orch-record-sync.path',
  ],
  [BOARD_WATCH_SCHEDULE_LABEL]: ['orch-board-watch.service'],
  [RECORD_TUNNEL_SCHEDULE_LABEL]: ['record-tunnel.service'],
  [COLLECT_SCHEDULE_LABEL]: ['hub-collect.service'],
  [MACHINE_SLEEP_SCHEDULE_LABEL]: ['machine-sleep.service', 'machine-sleep.timer'],
}

export function systemdActivationUnits(label: MaintenanceScheduleLabel): string[] {
  const units = SYSTEMD_UNITS[label]
  const activationUnits = units.filter((name) =>
    SYSTEMD_ACTIVATION_UNIT_SUFFIXES.some((suffix) => name.endsWith(suffix)),
  )
  return activationUnits.length > 0
    ? activationUnits
    : units.filter((name) => name.endsWith('.service'))
}

export function schedulePlatformSupported(platform: NodeJS.Platform): boolean {
  return platform === 'darwin' || platform === 'linux'
}

const maintenanceScheduleLabels = new Set<string>(MAINTENANCE_SCHEDULE_LABELS)

export function isMaintenanceScheduleLabel(label: string): label is MaintenanceScheduleLabel {
  return maintenanceScheduleLabels.has(label)
}

export const NOT_SCHEDULED_BY_THIS_INSTALL = 'not scheduled by this install' as const
export const SCHEDULED_BY_THIS_INSTALL = { scheduled: true, reason: null } as const

export const MAINTENANCE_SCHEDULE_DESCRIPTION =
  'scheduled sweep, monitor, load sampling, defect repair, spare work, Docker prune, canon evaluation, canon audit, canon mirror, note maintenance, record sync, board watching, hub collection, machine sleep, and the record tunnel' as const

export type CheckoutScheduleOwnerFact = {
  label: string
  checkoutOnly: boolean
}

export type ScheduleExpectation =
  | { scheduled: true; reason: null }
  | { scheduled: false; reason: typeof NOT_SCHEDULED_BY_THIS_INSTALL }

/** Answer whether this install owns a label through a checkout-only darwin installer. */
export function checkoutOnlyOwnerOwnsLabel(
  label: string,
  platform: NodeJS.Platform,
  installationKind: 'distribution' | 'checkout' | null,
  checkoutOwners: readonly CheckoutScheduleOwnerFact[],
): boolean {
  return (
    installationKind === 'checkout' &&
    platform === 'darwin' &&
    checkoutOwners.some((owner) => owner.label === label && owner.checkoutOnly)
  )
}

/** Answer whether this installation owns a schedule on this platform. */
export function scheduleExpectation(
  label: string,
  platform: NodeJS.Platform,
  installationKind: 'distribution' | 'checkout' | null,
  machineLevel: 'record' | 'full',
  checkoutOwners: readonly CheckoutScheduleOwnerFact[],
): ScheduleExpectation {
  const scheduled =
    schedulePlatformSupported(platform) &&
    (installationKind === 'distribution'
      ? machineLevel === 'full' && isMaintenanceScheduleLabel(label)
      : checkoutOnlyOwnerOwnsLabel(label, platform, installationKind, checkoutOwners))
  return scheduled
    ? SCHEDULED_BY_THIS_INSTALL
    : { scheduled: false, reason: NOT_SCHEDULED_BY_THIS_INSTALL }
}
