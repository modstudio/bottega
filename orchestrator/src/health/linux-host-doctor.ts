// concern: linux-host-doctor
/** Reports shared Linux setup notices without reading host facts a second way. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { linuxHostNotices, scheduleGaps } from '../setup/linux-host-notices.ts'
import { gatherLinuxHostFacts } from '../setup/setup-facts.ts'

export type LinuxHostDoctorReport = { lines: string[]; failed: boolean }

export function linuxHostDoctorReport(
  gather: typeof gatherLinuxHostFacts = gatherLinuxHostFacts,
): LinuxHostDoctorReport {
  const facts = gather()
  if (facts.platform !== 'linux') return { lines: [], failed: false }
  const notices = linuxHostNotices(facts)
  const gaps = scheduleGaps(facts.schedules)
  if (notices.length === 0 && gaps.length === 0 && facts.schedules !== null) {
    return { lines: ['linux host     pass — setup host notices clear'], failed: false }
  }

  const lines = ['linux host']
  for (const notice of notices) {
    lines.push(`  ${notice.message}${notice.fix ? `; run ${notice.fix}` : ''}`)
  }
  if (facts.schedules === null) {
    lines.push(
      `  could not read schedule units; run systemctl --user list-units ${PLATFORM_SLUG}-*`,
    )
  }
  for (const gap of gaps) {
    lines.push(`  ${gap.label} ${gap.kind}; run ${gap.fix}`)
  }
  return { lines, failed: notices.some(({ blocking }) => blocking) }
}
