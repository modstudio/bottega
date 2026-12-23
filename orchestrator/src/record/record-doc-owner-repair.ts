// concern: record-doc-owner-repair
/** Reads the owner report and applies its legacy document moves through hosted document clients. */

import type { Database } from 'bun:sqlite'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { DocAudiences, DocForm, DocKind, DocStatus } from '../../../shared/docs.ts'
import { parseRecordSpaceMemberships } from '../../../shared/record-space-membership.ts'
import { hostedDocClient } from '../doc/doc-hosted-client.ts'
import type { DocDelivery } from '../doc/doc-write-allowed.ts'
import { type RecordApiClient, recordApiClient } from './record-api-client.ts'
import type { RecordIdentity } from './record-auth.ts'
import {
  type DocOwnerRepairDecision,
  decideDocOwnerRepair,
  type RepairDoc,
  sameRepairDocContent,
} from './record-doc-owner-repair-decision.ts'
import type { DocOwnerAddress, DocOwnerReport } from './record-doc-owner-report.ts'
import { gatherDocOwnerReport } from './record-doc-owner-report-gather.ts'

const PAGE_LIMIT = 100
const REPAIR_REASON = 'DEV-2969 repair of a legacy project-less document owner'

type HostedClient = Awaited<ReturnType<typeof hostedDocClient>>
type RepairPresentation = { log(value: string): void }
type RepairResult = { exitCode: 0 | 1; rows: number }

export type DocOwnerRepairDependencies = {
  apiClient: Pick<RecordApiClient, 'whoami' | 'listDocs'>
  gather(local: Database): Promise<DocOwnerReport>
  personalClient(address: DocOwnerAddress): Promise<HostedClient>
  sourceClient(address: DocOwnerAddress, spaceId: string): Promise<HostedClient>
}

type PreparedRow = {
  address: DocOwnerAddress
  addressText: string
  sourceSpaceId: string
  sourceSpaceSlug: string
  source: RepairDoc | null
  destination: RepairDoc | null
  decision: DocOwnerRepairDecision
  sourceClient: HostedClient | null
  destinationClient: HostedClient | null
}

function valueString(value: unknown, fallback = ''): string {
  return value == null ? fallback : String(value)
}

function valueStringList(value: unknown): string[] {
  return Array.isArray(value) ? value.map((item) => String(item)) : []
}

function relatedIds(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.map((item) =>
    item && typeof item === 'object' && 'id' in item
      ? String((item as { id: unknown }).id)
      : String(item),
  )
}

function repairDoc(row: Record<string, unknown>): RepairDoc {
  const articleSubject = row.articleSubject
  return {
    id: valueString(row.id),
    scope: valueString(row.scope),
    subject: row.subject == null ? null : String(row.subject),
    owner: row.owner == null ? null : String(row.owner),
    slug: valueString(row.slug),
    title: valueString(row.title),
    body: valueString(row.body),
    delivery: valueString(row.delivery, 'inject') as DocDelivery,
    audiences: valueStringList(row.audiences) as DocAudiences,
    parentId: row.parentId == null ? null : String(row.parentId),
    position: Number(row.position ?? 0),
    featured: Boolean(row.featured),
    status: valueString(row.status, 'current') as DocStatus,
    kind: valueString(row.kind, 'working') as DocKind,
    form: row.form == null ? null : (String(row.form) as DocForm),
    articleSubjectId:
      articleSubject && typeof articleSubject === 'object' && 'id' in articleSubject
        ? String((articleSubject as { id: unknown }).id)
        : row.articleSubjectId == null
          ? null
          : String(row.articleSubjectId),
    relatedSubjectIds: relatedIds(row.relatedSubjects ?? row.relatedSubjectIds),
    sourceFiles: valueStringList(row.sourceFiles),
    checkedAgainstCommit:
      row.checkedAgainstCommit == null ? null : String(row.checkedAgainstCommit),
    summary: row.summary == null ? null : String(row.summary),
    replacementSlug: row.replacementSlug == null ? null : String(row.replacementSlug),
    latestRevisionId: row.latestRevisionId == null ? null : String(row.latestRevisionId),
    deletedAt: row.deletedAt == null ? null : String(row.deletedAt),
  }
}

function docOwnerRepairAddress(address: DocOwnerAddress): string {
  return `${address.scope}/${address.subject ?? '_'}/${address.slug}`
}

function sameAddress(row: RepairDoc, address: DocOwnerAddress): boolean {
  return (
    row.scope === address.scope &&
    row.subject === address.subject &&
    row.owner === address.owner &&
    row.slug === address.slug
  )
}

async function liveAddress(
  client: HostedClient,
  address: DocOwnerAddress,
): Promise<RepairDoc | null> {
  const page = await client.listDocs({
    scope: address.scope,
    subject: address.subject,
    owner: address.owner,
    slug: address.slug,
    limit: 2,
  })
  const row = page.items.map(repairDoc).find((candidate) => sameAddress(candidate, address))
  return row ?? null
}

async function sourceWithChildren(
  client: HostedClient,
  address: DocOwnerAddress,
): Promise<{ source: RepairDoc | null; liveChildren: number }> {
  const source = await liveAddress(client, address)
  if (!source) return { source: null, liveChildren: 0 }
  let cursor: string | null = null
  let liveChildren = 0
  do {
    const page = await client.listDocs({
      scope: address.scope,
      subject: address.subject,
      limit: PAGE_LIMIT,
      cursor,
    })
    liveChildren += page.items.filter((row) => row.parentId === source.id).length
    cursor = page.nextCursor
  } while (cursor)
  return { source, liveChildren }
}

function reportRows(report: DocOwnerReport): Array<{
  address: DocOwnerAddress
  sourceSpaceId: string
  sourceSpaceSlug: string
}> {
  return report.hosted.flatMap((space) =>
    'projectLess' in space && !space.personal
      ? space.projectLess.map((address) => ({
          address,
          sourceSpaceId: space.spaceId,
          sourceSpaceSlug: space.slug,
        }))
      : [],
  )
}

function selectedRows(
  rows: ReturnType<typeof reportRows>,
  only: readonly string[],
): { rows: ReturnType<typeof reportRows>; missing: string[] } {
  if (only.length === 0) return { rows, missing: [] }
  const requested = new Set(only)
  const selected = rows.filter((row) => requested.has(docOwnerRepairAddress(row.address)))
  const found = new Set(selected.map((row) => docOwnerRepairAddress(row.address)))
  return { rows: selected, missing: [...requested].filter((address) => !found.has(address)) }
}

function writePermission(identity: RecordIdentity, spaceId: string): boolean {
  return (
    parseRecordSpaceMemberships(identity.memberships).find(
      (membership) => membership.spaceId === spaceId,
    )?.permission === 'write'
  )
}

async function prepareRow(
  row: ReturnType<typeof reportRows>[number],
  identity: RecordIdentity,
  dependencies: DocOwnerRepairDependencies,
): Promise<PreparedRow> {
  const addressText = docOwnerRepairAddress(row.address)
  try {
    const [sourceClient, destinationClient] = await Promise.all([
      dependencies.sourceClient(row.address, row.sourceSpaceId),
      dependencies.personalClient(row.address),
    ])
    const [{ source, liveChildren }, destination] = await Promise.all([
      sourceWithChildren(sourceClient, row.address),
      liveAddress(destinationClient, row.address),
    ])
    const decision = source
      ? decideDocOwnerRepair({
          source,
          liveChildren,
          destination,
          canWriteSource: writePermission(identity, row.sourceSpaceId),
          canWriteDestination:
            identity.personalSpaceId !== null &&
            writePermission(identity, identity.personalSpaceId),
        })
      : { action: 'refuse' as const, reason: 'source is no longer live' }
    return {
      ...row,
      addressText,
      source,
      destination,
      decision,
      sourceClient,
      destinationClient,
    }
  } catch (error) {
    return {
      ...row,
      addressText,
      source: null,
      destination: null,
      decision: {
        action: 'refuse',
        reason: error instanceof Error ? error.message : String(error),
      },
      sourceClient: null,
      destinationClient: null,
    }
  }
}

function outcomeLine(row: PreparedRow, outcome: string): string {
  return `${row.addressText}\t${row.sourceSpaceSlug}\t${outcome}`
}

function plannedOutcome(row: PreparedRow): string {
  return row.decision.action === 'refuse' ? `refused: ${row.decision.reason}` : 'would move'
}

function createInput(source: RepairDoc, identity: RecordIdentity) {
  return {
    scope: source.scope,
    subject: source.subject,
    owner: source.owner,
    slug: source.slug,
    title: source.title,
    body: source.body,
    delivery: source.delivery,
    audiences: source.audiences,
    parentRecordId: null,
    position: source.position,
    featured: source.featured,
    status: source.status,
    kind: source.kind,
    form: source.form,
    articleSubjectId: source.articleSubjectId,
    relatedSubjectIds: source.relatedSubjectIds,
    sourceFiles: source.sourceFiles,
    checkedAgainstCommit: source.checkedAgainstCommit,
    summary: source.summary,
    replacementSlug: source.replacementSlug,
    projectName: null,
    reason: REPAIR_REASON,
    author: identity.user.id,
    op: 'create' as const,
  }
}

async function ensureDestination(row: PreparedRow, identity: RecordIdentity): Promise<boolean> {
  if (row.decision.action === 'delete-existing-copy') return false
  if (!row.source || !row.destinationClient) return false
  try {
    await row.destinationClient.upsertDoc(createInput(row.source, identity))
    return true
  } catch (error) {
    const destination = await liveAddress(row.destinationClient, row.address)
    if (destination && sameRepairDocContent(row.source, destination)) {
      row.destination = destination
      return false
    }
    throw error
  }
}

async function applyRow(row: PreparedRow, identity: RecordIdentity): Promise<string> {
  if (row.decision.action === 'refuse') return `refused: ${row.decision.reason}`
  if (!row.source || !row.sourceClient || !row.destinationClient)
    return 'refused: hosted document clients were not available'
  let created: boolean
  try {
    created = await ensureDestination(row, identity)
  } catch (error) {
    return `refused: ${error instanceof Error ? error.message : String(error)}`
  }
  try {
    await row.sourceClient.deleteDoc(row.source.id, {
      reason: REPAIR_REASON,
      author: identity.user.id,
      expectedRevision: row.source.latestRevisionId!,
    })
  } catch {
    // Verification below distinguishes an applied delete with a lost response from a live source.
  }
  const [source, destination] = await Promise.all([
    liveAddress(row.sourceClient, row.address),
    liveAddress(row.destinationClient, row.address),
  ])
  if (destination && !source) return created ? 'moved' : 'already moved'
  if (destination && source) return 'copy exists, source still live; run the same command again'
  return 'refused: destination copy could not be verified'
}

function defaultDependencies(database: Database): DocOwnerRepairDependencies {
  const client = recordApiClient(undefined, undefined, database)
  return {
    apiClient: client,
    gather: (local) => gatherDocOwnerReport(local, client),
    personalClient: (address) =>
      hostedDocClient(address.scope, address.subject, { database, owner: { kind: 'personal' } }),
    sourceClient: (address, destinationSpaceId) =>
      hostedDocClient(address.scope, address.subject, { database, destinationSpaceId }),
  }
}

function presentPreMove(
  write: boolean,
  prepared: readonly PreparedRow[],
  missingLines: readonly string[],
  presentation: RepairPresentation,
): void {
  if (!write || (!prepared.length && !missingLines.length)) return
  presentation.log('pre-move list:')
  for (const row of prepared) presentation.log(outcomeLine(row, plannedOutcome(row)))
  for (const line of missingLines) presentation.log(line)
  presentation.log('results:')
}

function presentDryRun(
  prepared: readonly PreparedRow[],
  missingLines: readonly string[],
  presentation: RepairPresentation,
): RepairResult {
  for (const line of missingLines) presentation.log(line)
  for (const row of prepared) presentation.log(outcomeLine(row, plannedOutcome(row)))
  const refused = prepared.some((row) => row.decision.action === 'refuse')
  return { exitCode: missingLines.length || refused ? 1 : 0, rows: prepared.length }
}

async function applyPreparedRows(
  prepared: readonly PreparedRow[],
  identity: RecordIdentity,
  presentation: RepairPresentation,
): Promise<boolean> {
  const outcomes: string[] = []
  for (const row of prepared) {
    const outcome = await applyRow(row, identity)
    outcomes.push(outcome)
    presentation.log(outcomeLine(row, outcome))
  }
  return outcomes.some(
    (outcome) => outcome.startsWith('refused:') || outcome.startsWith('copy exists'),
  )
}

export async function repairDocOwners(
  input: { write: boolean; only: readonly string[] },
  presentation: RepairPresentation,
  database: Database,
  suppliedDependencies?: DocOwnerRepairDependencies,
): Promise<RepairResult> {
  const dependencies = suppliedDependencies ?? defaultDependencies(database)
  const report = await dependencies.gather(database)
  const unreadable = report.hosted.filter((space) => 'failure' in space)
  for (const space of unreadable)
    presentation.log(
      `${space.slug}\t${space.slug}\trefused: space could not be read — ${space.failure}`,
    )
  if (unreadable.length) return { exitCode: 1, rows: 0 }

  const selection = selectedRows(reportRows(report), input.only)
  const missingLines = selection.missing.map(
    (address) =>
      `${address}\t-\trefused: address is not listed by ${PLATFORM_SLUG} record doc-owners`,
  )
  const identity = (await dependencies.apiClient.whoami()) as RecordIdentity
  const prepared = await Promise.all(
    selection.rows.map((row) => prepareRow(row, identity, dependencies)),
  )
  presentPreMove(input.write, prepared, missingLines, presentation)
  if (!input.write) return presentDryRun(prepared, missingLines, presentation)

  const failed = await applyPreparedRows(prepared, identity, presentation)
  presentation.log(`run: ${PLATFORM_SLUG} record sync`)
  return { exitCode: selection.missing.length || failed ? 1 : 0, rows: prepared.length }
}
