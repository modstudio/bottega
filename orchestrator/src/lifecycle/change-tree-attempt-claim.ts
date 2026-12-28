// concern: lifecycle change-tree attempt claims
/** Guards adoption of a recorded change tree and records the adopting run's attempt claim. */

import type { LifecycleResourceRecord } from '../../../shared/lifecycle-contract.ts'
import { ProvisionClaimTaken } from './change-tree-write-fence.ts'
import type { LifecycleService } from './lifecycle-service.ts'
import { liveClaimsForTree, provisionAttemptAlive } from './tree-liveness.ts'

type Destination = Parameters<LifecycleService['resources']>[1]

type ClaimIdentity = {
  service: LifecycleService
  changeId: string
  holderId: string
  fresh: boolean
  destination: Destination
}

async function assertNoLiveAttempt(input: ClaimIdentity): Promise<void> {
  const recordedTree = (
    await input.service.resources({ changeId: input.changeId }, input.destination)
  ).find((resource) => resource.kind === 'tree')
  if (recordedTree) {
    const live = await liveClaimsForTree({
      claims: await input.service.claims({ resourceId: recordedTree.id }, input.destination),
      excludeAttemptHolderId: input.holderId,
      attemptAlive: input.fresh ? provisionAttemptAlive : undefined,
    })
    if (live.liveClaims.length) {
      const ErrorType = input.fresh ? ProvisionClaimTaken : Error
      throw new ErrorType(
        `change tree has live attempt claim${live.liveClaims.length === 1 ? '' : 's'} ${live.liveClaims.map((claim) => claim.holderId).join(', ')}`,
      )
    }
  }
}

export async function claimChangeTreeAttempt<T extends LifecycleResourceRecord>(
  input: ClaimIdentity & { machine: string; createTree(): Promise<T> },
): Promise<T> {
  await assertNoLiveAttempt(input)
  const tree = await input.createTree()
  try {
    await input.service.takeClaim(
      tree.id,
      { holderKind: 'attempt', holderId: input.holderId, machine: input.machine },
      input.destination,
    )
  } catch (error) {
    const clear = clearChangeTreeAttemptClaim({ ...input, resourceId: tree.id })
    let message = String((error as Error)?.message ?? error)
    try {
      await clear()
    } catch (cleanup) {
      message += `; could not clear this run's tree claim: ${String(cleanup)}`
    }
    throw Object.assign(new Error(message, { cause: error }), {
      ...('treeCreated' in tree ? { treeCreated: tree.treeCreated } : {}),
    })
  }
  return tree
}

export function clearChangeTreeAttemptClaim(input: {
  service: LifecycleService
  resourceId: string
  holderId: string
  machine: string
  destination: Destination
}) {
  return async () => {
    const claims = await input.service.claims({ resourceId: input.resourceId }, input.destination)
    for (const claim of claims)
      if (claim.holderKind === 'attempt' && claim.holderId === input.holderId)
        await input.service.clearClaim(claim.id, { machine: input.machine }, input.destination)
  }
}
