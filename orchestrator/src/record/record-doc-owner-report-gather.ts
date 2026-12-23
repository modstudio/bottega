// concern: record-doc-owner-report-gather
/** Gathers hosted and local facts for the doc owner report and runs it. Decides nothing itself. */

import type { Database } from 'bun:sqlite'
import { parseRecordSpaceMemberships } from '../../../shared/record-space-membership.ts'
import type { RecordWriteSpaceFacts } from '../../../shared/record-write-space.ts'
import { declaredRecordSpace } from '../project/declared-record-space.ts'
import { projects } from '../project/projects.ts'
import { recordApiClient } from './record-api-client.ts'
import {
  buildDocOwnerReport,
  type DocOwnerAddress,
  type DocOwnerReport,
  type HostedSpaceDocs,
  type LocalDocRow,
} from './record-doc-owner-report.ts'

const PAGE_LIMIT = 100
const MAX_PAGES = 500

type DocClient = Pick<ReturnType<typeof recordApiClient>, 'listDocs' | 'whoami'>

function addressOf(row: Record<string, unknown>): DocOwnerAddress {
  return {
    scope: String(row.scope),
    subject: row.subject == null ? null : String(row.subject),
    owner: row.owner == null ? null : String(row.owner),
    slug: String(row.slug),
  }
}

async function hostedSpaceDocs(
  client: DocClient,
  space: { spaceId: string; slug: string; personal: boolean },
): Promise<HostedSpaceDocs> {
  const docs: DocOwnerAddress[] = []
  try {
    let cursor: string | null | undefined
    for (let page = 0; page < MAX_PAGES; page++) {
      const result = await client.listDocs(
        { limit: PAGE_LIMIT, ...(cursor ? { cursor } : {}) },
        { destinationSpaceId: space.spaceId },
      )
      const unreadable = result.unreadable ?? []
      if (unreadable.length)
        return {
          ...space,
          failure: `${unreadable.length} unreadable hosted document(s): ${unreadable.map((row) => `${row.id} (${row.reason})`).join('; ')}`,
        }
      docs.push(...result.items.map(addressOf))
      if (!result.nextCursor) return { ...space, docs }
      cursor = result.nextCursor
    }
    return {
      ...space,
      failure: `more than ${MAX_PAGES * PAGE_LIMIT} documents; the listing was cut off`,
    }
  } catch (error) {
    return { ...space, failure: error instanceof Error ? error.message : String(error) }
  }
}

function localDocRows(local: Database): LocalDocRow[] {
  return local
    .query<
      {
        scope: string
        subject: string | null
        owner: string | null
        slug: string
        space_id: string | null
      },
      []
    >('SELECT scope,subject,owner,slug,space_id FROM doc ORDER BY scope,subject,owner,slug')
    .all()
    .map((row) => ({ ...addressOf(row), spaceId: row.space_id }))
}

export async function gatherDocOwnerReport(
  local: Database,
  client: DocClient = recordApiClient(),
): Promise<DocOwnerReport> {
  const identity = await client.whoami()
  const memberships = parseRecordSpaceMemberships(identity.memberships)
  const declaredSpaces: Record<string, string | null> = {}
  for (const project of [...projects(undefined, local), ...projects({ retired: true }, local)])
    declaredSpaces[project.name] = declaredRecordSpace(project.settings)
  const facts: RecordWriteSpaceFacts = {
    declaredSpaces,
    personalSpaceId: identity.personalSpaceId,
    memberships,
  }
  const hosted = await Promise.all(
    memberships.map((membership) =>
      hostedSpaceDocs(client, {
        spaceId: membership.spaceId,
        slug: membership.slug,
        personal: membership.spaceId === identity.personalSpaceId,
      }),
    ),
  )
  return buildDocOwnerReport({ hosted, local: localDocRows(local), facts })
}
