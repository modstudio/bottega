// concern: lifecycle change-tree attempt claims
/** Guards adoption of a recorded change tree and records the adopting run's attempt claim. */

import type { LifecycleResourceRecord } from '../../../shared/lifecycle-contract.ts'
import type { LifecycleService } from './lifecycle-service.ts'
import { liveClaimsForTree } from './tree-liveness.ts'

type Destination = Parameters<LifecycleService['resources']>[1]

export async function claimChangeTreeAttempt(input: {
  service: LifecycleService
  changeId: string
  holderId: string
  machine: string
  destination: Destination
  createTree(): Promise<LifecycleResourceRecord>
}): Promise<LifecycleResourceRecord> {
  const recordedTree = (
    await input.service.resources({ changeId: input.changeId }, input.destination)
  ).find((resource) => resource.kind === 'tree')
  if (recordedTree) {
    const live = await liveClaimsForTree({
      claims: await input.service.claims({ resourceId: recordedTree.id }, input.destination),
      excludeAttemptHolderId: input.holderId,
    })
    if (live.liveClaims.length)
      throw new Error(
        `change tree has live attempt claim${live.liveClaims.length === 1 ? '' : 's'} ${live.liveClaims.map((claim) => claim.holderId).join(', ')}`,
      )
  }
  const tree = await input.createTree()
  await input.service.takeClaim(
    tree.id,
    { holderKind: 'attempt', holderId: input.holderId, machine: input.machine },
    input.destination,
  )
  return tree
}
