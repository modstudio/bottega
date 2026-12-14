// concern: machine sleep config policy
/** Validates machine sleep configuration without performing I/O. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'

export function requireValidSnapshotRetention(keep: number): void {
  if (Number.isInteger(keep) && keep >= 1) return
  throw new Error(
    `machine.sleep.keep_snapshots must be an integer at least 1; set it with \`${PLATFORM_SLUG} machine config set --machine machine.sleep.keep_snapshots 2\``,
  )
}

export function requireValidBriefMinutes(minutes: number): void {
  if (Number.isInteger(minutes) && minutes >= 1) return
  throw new Error(
    `machine.sleep.brief_minutes must be an integer at least 1; set it with \`${PLATFORM_SLUG} machine config set --machine machine.sleep.brief_minutes 5\``,
  )
}
