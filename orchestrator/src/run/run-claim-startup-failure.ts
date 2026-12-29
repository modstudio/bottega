// concern: failed run claim resource settlement

import { db } from '../database/db.ts'
import { teardownTerminalRunResources } from '../resources/resource-ownership.ts'
import { carriedRefusalFailure } from './run-prelaunch-refusal.ts'
import { errorTail } from './run-process.ts'
import { recordRunStartupFailure } from './run-startup-failure.ts'

export async function settleFailedClaimStartup(
  runId: string,
  started: number,
  error: unknown,
  adoptedClaim?: () => Promise<void>,
): Promise<Error> {
  let why = errorTail(String((error as Error)?.message ?? error))
  try {
    recordRunStartupFailure(runId, why, started, carriedRefusalFailure(error))
  } finally {
    if (adoptedClaim) {
      try {
        await adoptedClaim()
      } catch (cleanup) {
        why += `; could not clear this run's tree claim: ${String(cleanup)}`
      }
    } else if (!preservesTree(error)) {
      teardownTerminalRunResources(db(), runId)
    }
  }
  return Object.assign(new Error(`run ${runId} could not start: ${why}`, { cause: error }), {
    runId,
  })
}

function preservesTree(error: unknown): boolean {
  return (
    error instanceof Error &&
    (('treeCreated' in error && error.treeCreated === false) ||
      ('preserveTree' in error && error.preserveTree === true))
  )
}
