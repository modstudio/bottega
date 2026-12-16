// concern: close-out
/** Owns explicit close-out presentation and exit mapping. Must not know CLI grammar. */

import { writableDb } from '../database/db.ts'
import { closeOutRun } from './close-out.ts'
import type { ReleaseChangeTree } from './close-out-change-tree.ts'
import { annotateHeldLandingInFlight } from './close-out-in-flight.ts'
import { closeOutJson, formatCloseOutReport } from './close-out-report.ts'

export async function closeOutCommand(
  id: string,
  nonBlocking: boolean,
  presentation: { log(value: string): void; setExitCode(code: number): void },
  json: boolean,
  releaseChangeTree: ReleaseChangeTree,
): Promise<void> {
  writableDb()
  const result = await annotateHeldLandingInFlight(
    await closeOutRun(id, {
      intent: 'requested',
      lockTimeoutMs: nonBlocking ? 0 : undefined,
      releaseChangeTree,
    }),
  )
  const reportOutcome = result.reportOutcome ?? result.outcome
  presentation.log(json ? JSON.stringify(closeOutJson(result)) : formatCloseOutReport(result))
  if (reportOutcome === 'held' || reportOutcome === 'failed') presentation.setExitCode(1)
}
