// concern: linux-host-doctor
/** Reports shared Linux setup notices without reading host facts a second way. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { InstallationKind } from '../../../shared/install-root.ts'
import type { MachineLevel } from '../../../shared/machine-config.ts'
import { linuxHostNotices, schedulesRequired } from '../setup/linux-host-notices.ts'
import { gatherLinuxHostFacts } from '../setup/setup-facts.ts'
import { scheduleGaps } from '../setup/setup-schedule-policy.ts'

export type LinuxHostDoctorReport = { lines: string[]; failed: boolean }

export function linuxHostDoctorReport(
  platform: NodeJS.Platform,
  installationKind: InstallationKind | null,
  machineLevel: MachineLevel | null,
  gather: typeof gatherLinuxHostFacts = gatherLinuxHostFacts,
  relativePathsRequired: boolean | null = null,
): LinuxHostDoctorReport {
  if (platform !== 'linux') return { lines: [], failed: false }
  const facts = gather({
    platform,
    installationKind: () => installationKind,
    machineLevel: () => machineLevel,
    relativePathsRequired: () => relativePathsRequired,
  })
  const notices = linuxHostNotices(facts)
  const gaps = schedulesRequired(facts)
    ? scheduleGaps(facts.schedules)
        .filter(({ kind }) => kind !== 'not-loaded' || facts.scheduleManager !== false)
        .filter((gap, index, all) => all.findIndex(({ label }) => label === gap.label) === index)
    : []
  if (notices.length === 0 && gaps.length === 0 && facts.schedules !== null) {
    return { lines: ['linux host     pass — setup host notices clear'], failed: false }
  }

  const lines = ['linux host']
  for (const notice of notices) {
    lines.push(
      `  ${notice.message}${notice.fix ? `${notice.prerequisite ? '; fix:' : '; run'} ${notice.fix}` : ''}`,
    )
  }
  if (facts.schedules === null) {
    lines.push(`  could not read schedule units; run ${PLATFORM_SLUG} machine setup plan`)
  }
  for (const gap of gaps) {
    lines.push(`  ${gap.label} ${gap.kind}; run ${gap.fix}`)
  }
  return { lines, failed: notices.some(({ blocking }) => blocking) }
}
