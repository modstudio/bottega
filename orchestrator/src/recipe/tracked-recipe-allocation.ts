// concern: tracked recipe allocation
/** Allocates run-scoped recipe resources and deterministic change-tree allocations. */

import { db, nowIso, sessionId, writeTransaction } from '../database/db.ts'
import { projects } from '../project/projects.ts'
import { dockerRunResources } from '../resources/docker-resources.ts'
import {
  claimIndex,
  claimRecipePort,
  claimString,
  RECIPE_PORT_BAND,
  releaseRecipeAllocationClaims,
} from '../resources/resource-claims.ts'
import type { TrackedRecipe } from './recipe-schema.ts'
import type { StepResult } from './recipe-step.ts'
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

export function composeContext(input: {
  runId: string
  treeRoot: string
  commandRoot?: string
  treeExists?: boolean
  explicitProjectName?: string
}):
  | {
      ok: true
      context: {
        treeRoot: string
        commandRoot?: string
        treeExists?: boolean
        projectName: string
        rootRunId: string
        explicitProjectName?: string
        mainComposeProjects: string[]
      }
    }
  | { ok: false; failure: StepResult } {
  const owner = db()
    .query(
      `SELECT COALESCE(r.parent_run_record_id,r.record_id) root_run_record_id,p.name project_name
       FROM run r JOIN project p ON p.record_id=r.project_record_id WHERE r.record_id=?`,
    )
    .get(input.runId) as { root_run_record_id: string; project_name: string } | null
  if (!owner) {
    return {
      ok: false,
      failure: {
        name: 'compose',
        phase: 'verify',
        status: 'refused',
        exitCode: null,
        argv: null,
        detail: `run ${input.runId} has no registered project; attach it to a project and retry`,
        durationMs: 0,
      },
    }
  }
  const inventory = dockerRunResources(projects().map((project) => project.path))
  if (!inventory.ascertainable) {
    return {
      ok: false,
      failure: {
        name: 'compose',
        phase: 'verify',
        status: 'failed',
        exitCode: null,
        argv: null,
        detail: `${inventory.reason}; restore Docker access and retry`,
        durationMs: 0,
      },
    }
  }
  const mainComposeProjects = new Set(
    inventory.resources.flatMap((resource) =>
      resource.mainCheckout && resource.composeProject ? [resource.composeProject] : [],
    ),
  )
  for (const container of inventory.composeContainers ?? []) {
    if (container.mainCheckout) mainComposeProjects.add(container.composeProject)
  }
  return {
    ok: true,
    context: {
      ...input,
      projectName: owner.project_name,
      rootRunId: owner.root_run_record_id,
      ...(input.explicitProjectName ? { explicitProjectName: input.explicitProjectName } : {}),
      mainComposeProjects: [...mainComposeProjects],
    },
  }
}

export const trackedAllocator: TrackedAllocator = {
  allocate(input) {
    return writeTransaction(() => {
      const database = db()
      const owner = database
        .query(
          `SELECT COALESCE(parent_run_record_id,record_id) root_run_record_id,project_record_id
           FROM run WHERE record_id=?`,
        )
        .get(input.runId) as { root_run_record_id: string; project_record_id: string | null } | null
      if (!owner?.project_record_id) {
        throw new Error(`tracked recipe allocation for run ${input.runId} requires a project`)
      }
      const claimNumberWatermark = (
        database.query('SELECT COALESCE(MAX(number),0) number FROM resource_claim').get() as {
          number: number
        }
      ).number
      const identity = {
        rootRunId: owner.root_run_record_id,
        runId: input.runId,
        projectId: owner.project_record_id,
        claimedAt: nowIso(),
      }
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
      const insertedClaimIds = (
        database
          .query(
            `SELECT record_id FROM resource_claim
             WHERE number>? AND root_run_record_id=? AND run_record_id=?
               AND kind IN ('port','index','string','database')
             ORDER BY number`,
          )
          .all(claimNumberWatermark, owner.root_run_record_id, input.runId) as {
          record_id: string
        }[]
      ).map((row) => row.record_id)
      return { allocations: { index, ports, databases, strings }, insertedClaimIds }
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
        const database = db()
        const owner = database
          .query(
            `SELECT COALESCE(parent_run_record_id,record_id) root_run_record_id,project_record_id
             FROM run WHERE record_id=?`,
          )
          .get(allocationInput.runId) as {
          root_run_record_id: string
          project_record_id: string | null
        } | null
        if (!owner?.project_record_id)
          throw new Error(
            `tracked recipe allocation for run ${allocationInput.runId} requires a project`,
          )
        const watermark = (
          database.query('SELECT COALESCE(MAX(number),0) number FROM resource_claim').get() as {
            number: number
          }
        ).number
        const identity = {
          rootRunId: owner.root_run_record_id,
          runId: allocationInput.runId,
          projectId: owner.project_record_id,
          claimedAt: nowIso(),
        }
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
        const insertedClaimIds = (
          database
            .query(
              `SELECT record_id FROM resource_claim
               WHERE number>? AND root_run_record_id=? AND run_record_id=?
                 AND kind IN ('index','string') ORDER BY number`,
            )
            .all(watermark, owner.root_run_record_id, allocationInput.runId) as {
            record_id: string
          }[]
        ).map((row) => row.record_id)
        return {
          allocations: { index, ports: input.ports, databases: input.databases, strings },
          insertedClaimIds,
        }
      })
    },
    release(attempt, reason) {
      trackedAllocator.release(attempt, reason)
    },
  }
}
