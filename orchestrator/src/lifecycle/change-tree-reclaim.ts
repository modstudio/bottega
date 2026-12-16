// concern: lifecycle change tree reclaim
/** Owner-checked destructive reclaim. */

import { reclaimMachineChangeTree } from './reconciler-adapter.ts'

export async function reclaimChangeTree(change: string): Promise<void> {
  await reclaimMachineChangeTree(change)
}
