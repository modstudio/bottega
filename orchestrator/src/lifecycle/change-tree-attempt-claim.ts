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
      attemptAlive: provisionAttemptAlive,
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
  input: ClaimIdentity & {
    machine: string
    createTree(claim: (tree: LifecycleResourceRecord) => Promise<void>): Promise<T>
  },
): Promise<T> {
  await assertNoLiveAttempt(input)
  let resourceId: string | undefined
  try {
    return await input.createTree(async (tree) => {
      resourceId = tree.id
      try {
        await input.service.takeClaim(
          tree.id,
          { holderKind: 'attempt', holderId: input.holderId, machine: input.machine },
          input.destination,
        )
      } catch (error) {
        // A claim refusal is separate from a failed lifecycle write fence.
        throw new Error(String((error as Error)?.message ?? error), { cause: error })
      }
    })
  } catch (error) {
    if (!resourceId) throw error
    try {
      await clearChangeTreeAttemptClaim({ ...input, resourceId })()
    } catch (cleanup) {
      throw Object.assign(
        new Error(
          `${String((error as Error)?.message ?? error)}; could not clear this run's tree claim: ${String(cleanup)}`,
          { cause: error },
        ),
        error,
      )
    }
    throw error
  }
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
