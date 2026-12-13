// concern: record release client
/** Reads the bounded hosted latest-release projection. Must not know local release execution. */

import { z } from 'zod'
import { recordApiRequest } from './record-api-client.ts'

const release = z.object({
  id: z.string(),
  rung: z.string(),
  candidateCommit: z.string(),
  trunk: z.string().nullable(),
  trunkTip: z.string().nullable(),
  commitsBehindTrunk: z.number().nullable(),
  behindTrunkReason: z.string().nullable(),
  liveCommitBefore: z.string().nullable(),
  liveCommitAfter: z.string().nullable(),
  rollback: z.boolean(),
  rollbackReason: z.string().nullable(),
  actor: z.string(),
  sessionId: z.string().nullable(),
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  exitCode: z.number().nullable(),
  liveMatchesCandidate: z.boolean().nullable(),
  warning: z.string().nullable(),
})

const latest = z.object({
  items: z.array(
    z.object({ rung: z.string(), lastGood: release.nullable(), latestAttempt: release.nullable() }),
  ),
})

export async function readLatestRecordReleases(
  projectId: string,
  destinationSpaceId: string,
) {
  return recordApiRequest(
    `/v1/releases/latest?projectId=${encodeURIComponent(projectId)}`,
    { destinationSpaceId, schema: (body) => latest.parse(body) },
  )
}
