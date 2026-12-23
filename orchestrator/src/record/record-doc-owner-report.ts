// concern: record-doc-owner-report
/** Pure report of project-less docs per hosted space and of local docs whose owner differs. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { RECORD_PERSONAL_SPACE_REMEDY } from '../../../shared/record-remedies.ts'
import {
  projectWriteSpace,
  type RecordWriteSpaceFacts,
} from '../../../shared/record-write-space.ts'
import { docWriteProjectName } from '../doc/doc-write-allowed.ts'
import { recordCacheAddressOwner } from './record-cache-ownership.ts'

export type DocOwnerAddress = {
  scope: string
  subject: string | null
  owner: string | null
  slug: string
}

export type HostedSpaceDocs =
  | { spaceId: string; slug: string; personal: boolean; docs: readonly DocOwnerAddress[] }
  | { spaceId: string; slug: string; personal: boolean; failure: string }

export type LocalDocRow = DocOwnerAddress & { spaceId: string | null }

type LocalOwnerChange = { address: DocOwnerAddress; stored: string | null; owner: string }
type LocalOwnerUndetermined = { address: DocOwnerAddress; remedy: string }

export type DocOwnerReport = {
  hosted: Array<
    | { spaceId: string; slug: string; personal: boolean; projectLess: readonly DocOwnerAddress[] }
    | { spaceId: string; slug: string; personal: boolean; failure: string }
  >
  localDocs: number
  localChanges: LocalOwnerChange[]
  localUndetermined: LocalOwnerUndetermined[]
}

function docAddressText(address: DocOwnerAddress): string {
  const parts = [address.scope, address.subject ?? '-', address.slug]
  return address.owner ? `${parts.join('/')} (owner ${address.owner})` : parts.join('/')
}

function isProjectLess(address: DocOwnerAddress): boolean {
  return docWriteProjectName(address.scope, address.subject) === null
}

/**
 * The owner a doc has: the cache's own decision, fed the projects the register declares. A
 * registered project resolves through its declared space; any other doc belongs to the personal
 * space. The remedy names why an owner could not be told.
 */
function docOwnerSpace(
  address: DocOwnerAddress,
  facts: RecordWriteSpaceFacts,
): { spaceId: string } | { refused: string; remedy: string } {
  const project = docWriteProjectName(address.scope, address.subject)
  const registered = project !== null && project in facts.declaredSpaces
  const projectSpaces = new Map<string, string | null>()
  let remedy = RECORD_PERSONAL_SPACE_REMEDY
  if (registered) {
    const decision = projectWriteSpace(project, facts)
    projectSpaces.set(project, 'spaceId' in decision ? decision.spaceId : null)
    if ('refused' in decision) remedy = decision.remedy
  }
  const spaceId = recordCacheAddressOwner({
    scope: address.scope,
    subject: address.subject,
    personalSpaceId: facts.personalSpaceId,
    projectSpaces,
  })
  return spaceId ? { spaceId } : { refused: 'owner-undetermined', remedy }
}

export function buildDocOwnerReport(input: {
  hosted: readonly HostedSpaceDocs[]
  local: readonly LocalDocRow[]
  facts: RecordWriteSpaceFacts
}): DocOwnerReport {
  const localChanges: LocalOwnerChange[] = []
  const localUndetermined: LocalOwnerUndetermined[] = []
  for (const { spaceId, ...address } of input.local) {
    const decision = docOwnerSpace(address, input.facts)
    if ('refused' in decision) localUndetermined.push({ address, remedy: decision.remedy })
    else if (decision.spaceId !== spaceId)
      localChanges.push({ address, stored: spaceId, owner: decision.spaceId })
  }
  return {
    hosted: input.hosted.map((space) =>
      'failure' in space
        ? space
        : {
            spaceId: space.spaceId,
            slug: space.slug,
            personal: space.personal,
            projectLess: space.docs.filter(isProjectLess),
          },
    ),
    localDocs: input.local.length,
    localChanges,
    localUndetermined,
  }
}

export function docOwnerReportExitCode(report: DocOwnerReport): 0 | 1 {
  return report.hosted.some((space) => 'failure' in space) ? 1 : 0
}

export function renderDocOwnerReport(report: DocOwnerReport): string {
  const lines = ['project-less docs per hosted space:']
  for (const space of report.hosted) {
    const label = `${space.slug} (${space.spaceId})${space.personal ? ' personal' : ''}`
    if ('failure' in space) {
      lines.push(`  ${label}: could not be read — ${space.failure}`)
      continue
    }
    lines.push(`  ${label}: ${space.projectLess.length}`)
    if (!space.personal)
      for (const doc of space.projectLess) lines.push(`    ${docAddressText(doc)}`)
  }
  lines.push(
    `local docs whose owner differs from their stored space: ${report.localChanges.length} of ${report.localDocs}`,
  )
  for (const change of report.localChanges)
    lines.push(
      `  ${docAddressText(change.address)}: stored ${change.stored ?? '(none)'}, owner ${change.owner}`,
    )
  if (report.localUndetermined.length) {
    lines.push(`local docs whose owner cannot be determined: ${report.localUndetermined.length}`)
    for (const row of report.localUndetermined)
      lines.push(`  ${docAddressText(row.address)}: ${row.remedy}`)
  }
  const unreadable = report.hosted.filter((space) => 'failure' in space)
  if (unreadable.length)
    lines.push(
      `${unreadable.length} hosted space(s) could not be read (${unreadable.map((space) => space.slug).join(', ')}); the counts above omit them; fix access and run \`${PLATFORM_SLUG} record doc-owners\` again`,
    )
  return lines.join('\n')
}
