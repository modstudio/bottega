// concern: record-doctor-doc-owners
/** Turns the doc owner report into one doctor check. Reuses the report; decides nothing about owners. */

import type { Database } from 'bun:sqlite'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { docWriteProjectName } from '../doc/doc-write-allowed.ts'
import type { DocOwnerAddress, DocOwnerReport } from './record-doc-owner-report.ts'
import { gatherDocOwnerReport } from './record-doc-owner-report-gather.ts'
import type { RecordDoctorCheck } from './record-doctor-check.ts'

const NAME = 'record doc owners: project-less docs outside the personal space'
const SEE_REPORT = `run \`${PLATFORM_SLUG} record doc-owners\` for the full report`

const addressText = (address: DocOwnerAddress): string =>
  [address.scope, address.subject ?? '-', address.slug].join('/')

/** The report has no warning severity to lean on, so a legacy row fails the check until it is moved. */
export function decideDocOwnerCheck(report: DocOwnerReport): RecordDoctorCheck {
  const lines: string[] = []
  let unreadable = 0
  for (const space of report.hosted) {
    if ('failure' in space) {
      unreadable += 1
      lines.push(`${space.slug}: could not be read: ${space.failure}`)
    } else if (!space.personal)
      for (const doc of space.projectLess) lines.push(`${space.slug}: ${addressText(doc)}`)
  }
  for (const change of report.localChanges) {
    if (change.stored === null || docWriteProjectName(change.address.scope, change.address.subject))
      continue
    lines.push(`local cache, stored in ${change.stored}: ${addressText(change.address)}`)
  }
  if (!lines.length) return { name: NAME, status: 'pass', section: 'customer' }
  const prefix = unreadable ? `${unreadable} space(s) unreadable; ` : ''
  return {
    name: NAME,
    status: 'fail',
    detail: `${prefix}${SEE_REPORT}\n${lines.join('\n')}`,
    section: 'customer',
  }
}

export async function recordDocOwnerChecks(local: Database): Promise<RecordDoctorCheck[]> {
  try {
    return [decideDocOwnerCheck(await gatherDocOwnerReport(local))]
  } catch (error) {
    return [
      {
        name: NAME,
        status: 'fail',
        detail: `could not establish: ${error instanceof Error ? error.message : String(error)}; ${SEE_REPORT}`,
        section: 'customer',
      },
    ]
  }
}
