// concern: lifecycle change tree resource intent
/** Reasserts creation intent when the hosted record returns an existing released resource. */

import type { LifecycleResourceRecord } from '../../../shared/lifecycle-contract.ts'

export async function writePresentResourceIntent(
  writeIntent: () => Promise<LifecycleResourceRecord>,
  writeObservation: (
    resource: LifecycleResourceRecord,
  ) => Promise<LifecycleResourceRecord>,
): Promise<LifecycleResourceRecord> {
  const resource = await writeIntent()
  return resource.desired === 'present' ? resource : writeObservation(resource)
}
