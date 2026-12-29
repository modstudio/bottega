// concern: board claim queries scoped to a space
import { recordApiClient } from '../record/record-api-client.ts'
import { listAllBoardClaims } from '../record/record-api-client-board-claims.ts'
import type { HostedBoardClaim } from '../record/record-board-contract.ts'
import { listLocalClaimsInSpace } from './board-claim-service.ts'
import { boardMode } from './board-mode.ts'
import { claimResult } from './board-operation-results.ts'

export async function hostedBoardClaimProject(
  recordId: string,
  projects: readonly { name: string; recordId: string }[],
): Promise<string | null> {
  const signal = AbortSignal.timeout(15_000)
  const client = recordApiClient()
  for (const project of projects) {
    let after: string | undefined
    do {
      const page = await client.listBoardClaims(project.name, project.recordId, { after, signal })
      if (page.claims.some((row) => row.id === recordId)) return project.name
      after = page.nextCursor ?? undefined
    } while (after)
  }
  return null
}

export async function typedBoardClaimList(
  space: { projects: readonly { name: string; recordId: string }[]; includesPersonal: boolean },
  project: string | undefined,
  all: boolean,
) {
  const selected = space.projects.filter(({ name }) => project === undefined || project === name)
  if (boardMode('shared', process.env) === 'local') {
    const claims = listLocalClaimsInSpace(
      {
        projectIds: selected.map(({ recordId }) => recordId),
        includesPersonal: project === undefined && space.includesPersonal,
      },
      all,
    )
    return { claims: claims.map(claimResult) }
  }
  const hosted: HostedBoardClaim[] = []
  const client = recordApiClient()
  const signal = AbortSignal.timeout(15_000)
  for (const { name, recordId } of selected) {
    hosted.push(...(await listAllBoardClaims(client, name, recordId, { openOnly: !all, signal })))
  }
  return { claims: (all ? hosted : hosted.filter((claim) => claim.live)).map(claimResult) }
}
