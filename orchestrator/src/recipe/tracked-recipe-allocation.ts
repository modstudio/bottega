// concern: tracked recipe allocation
/** Allocates run-scoped recipe resources and deterministic change-tree allocations. */

import { db, nowIso, sessionId, writeTransaction } from '../database/db.ts'
import {
  claimIndex,
  claimRecipePort,
  claimString,
  RECIPE_PORT_BAND,
  releaseRecipeAllocationClaims,
} from '../resources/resource-claims.ts'
import type { TrackedRecipe } from './recipe-schema.ts'
import { claimTrackedNamedAllocations } from './tracked-allocation-claims.ts'
import { renderTrackedNamedAllocations, trackedAllocationKeys } from './tracked-allocation-keys.ts'
import type { AllocationAttempt } from './tracked-recipe-types.ts'

export type TrackedAllocator = {
  allocate(input: {
    runId: string
    recipe: TrackedRecipe
    staticVars: Record<string, string>
  }): AllocationAttempt
  release(attempt: AllocationAttempt, reason: string): void
}

type AllocationOwner = { root_run_record_id: string; project_record_id: string }

function allocationStart(runId: string): {
  database: ReturnType<typeof db>
  owner: AllocationOwner
  watermark: number
  identity: {
    rootRunId: string
    runId: string
    projectId: string
    claimedAt: string
  }
} {
  const database = db()
  const owner = database
    .query(
      `SELECT COALESCE(parent_run_record_id,record_id) root_run_record_id,project_record_id
       FROM run WHERE record_id=?`,
    )
    .get(runId) as AllocationOwner | null
  if (!owner?.project_record_id)
    throw new Error(`tracked recipe allocation for run ${runId} requires a project`)
  const watermark = (
    database.query('SELECT COALESCE(MAX(number),0) number FROM resource_claim').get() as {
      number: number
    }
  ).number
  return {
    database,
    owner,
    watermark,
    identity: {
      rootRunId: owner.root_run_record_id,
      runId,
      projectId: owner.project_record_id,
      claimedAt: nowIso(),
    },
  }
}

function insertedClaimIds(
  database: ReturnType<typeof db>,
  input: { watermark: number; owner: AllocationOwner; runId: string; kinds: string },
): string[] {
  return (
    database
      .query(
        `SELECT record_id FROM resource_claim
         WHERE number>? AND root_run_record_id=? AND run_record_id=?
           AND kind IN (${input.kinds}) ORDER BY number`,
      )
      .all(input.watermark, input.owner.root_run_record_id, input.runId) as {
      record_id: string
    }[]
  ).map((row) => row.record_id)
}

export const trackedAllocator: TrackedAllocator = {
  allocate(input) {
    return writeTransaction(() => {
      const { database, owner, watermark, identity } = allocationStart(input.runId)
      const renderAllocationKeys = (index: number) =>
        trackedAllocationKeys({
          recipe: input.recipe,
          staticVars: input.staticVars,
          projectId: identity.projectId,
          index,
        })
      const index = claimIndex(database, { ...identity, renderAllocationKeys })
      const ports: Record<string, number> = {}
      for (const name of input.recipe.allocate?.ports ?? []) {
        ports[name] = claimRecipePort(database, { ...identity, band: RECIPE_PORT_BAND, name })
      }
      const { strings, databases } = claimTrackedNamedAllocations(database, {
        identity,
        recipe: input.recipe,
        staticVars: input.staticVars,
        index,
      })
      const inserted = insertedClaimIds(database, {
        watermark,
        owner,
        runId: input.runId,
        kinds: "'port','index','string','database'",
      })
      return { allocations: { index, ports, databases, strings }, insertedClaimIds: inserted }
    })
  },
  release(attempt, reason) {
    writeTransaction(() => {
      releaseRecipeAllocationClaims(db(), {
        claimIds: attempt.insertedClaimIds,
        settledAt: nowIso(),
        reason,
        by: { verb: 'tracked-recipe:trackedAllocator', session: sessionId() },
      })
    })
  },
}

/** Existing non-child allocations plus deterministic change-tree child allocations. */
export function changeTreeTrackedAllocator(input: {
  ports: Record<string, number>
  databases: Record<string, string>
}): TrackedAllocator {
  return {
    allocate(allocationInput) {
      return writeTransaction(() => {
        const { database, owner, watermark, identity } = allocationStart(allocationInput.runId)
        const index = claimIndex(database, {
          ...identity,
          renderAllocationKeys: (candidate) =>
            trackedAllocationKeys({
              recipe: {
                ...allocationInput.recipe,
                allocate: { ...allocationInput.recipe.allocate, databases: {} },
              },
              staticVars: allocationInput.staticVars,
              projectId: identity.projectId,
              index: candidate,
            }),
        })
        const strings: Record<string, string> = {}
        for (const allocation of renderTrackedNamedAllocations({
          recipe: allocationInput.recipe,
          staticVars: allocationInput.staticVars,
          index,
        }).strings) {
          strings[allocation.name] = claimString(database, { ...identity, ...allocation })
        }
        const inserted = insertedClaimIds(database, {
          watermark,
          owner,
          runId: allocationInput.runId,
          kinds: "'index','string'",
        })
        return {
          allocations: { index, ports: input.ports, databases: input.databases, strings },
          insertedClaimIds: inserted,
        }
      })
    },
    release(attempt, reason) {
      trackedAllocator.release(attempt, reason)
    },
  }
}
