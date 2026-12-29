// concern: recipe resource claims
/** Binds recipe allocation callbacks to the run that owns their claims. */

import { db, nowIso, writeTransaction } from '../database/db.ts'
import type { ClaimRecipePort, RecordRecipeResource } from '../worktree/worktree-create.ts'
import {
  claimRecipePort,
  claimRecipePortBlock,
  RECIPE_PORT_BAND,
  recordDatabaseClaim,
} from './resource-claims.ts'

export function recipeClaimRecorders(owner: {
  rootRunId: string
  runId: string
  projectId: string | null
}): {
  recordRecipeResource: RecordRecipeResource
  claimRecipeServePort: ClaimRecipePort
} {
  return {
    recordRecipeResource: ({ provider, name }) => {
      writeTransaction(() =>
        recordDatabaseClaim(db(), { ...owner, claimedAt: nowIso(), provider, name }),
      )
    },
    claimRecipeServePort: (request) =>
      writeTransaction(() => {
        const allocation = { ...owner, claimedAt: nowIso(), band: RECIPE_PORT_BAND }
        return request?.block
          ? claimRecipePortBlock(db(), {
              ...allocation,
              label: request.block.label,
              probe: request.block.probe,
              contention: request.block.contention,
            })
          : claimRecipePort(db(), allocation)
      }),
  }
}
