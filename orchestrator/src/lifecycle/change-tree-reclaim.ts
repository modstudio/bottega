// concern: lifecycle change tree reclaim
/** Owner-checked destructive reclaim. The record-backed adapter is installed with reconciliation. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'

export async function reclaimChangeTree(change: string): Promise<never> {
  throw new Error(
    `change tree reclaim for ${change} is unavailable until this machine can read the change lifecycle record; run ${PLATFORM_SLUG} change show ${change}`,
  )
}
