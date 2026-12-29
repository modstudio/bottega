// concern: canon-import
/** Mirrors one hosted canon import transaction into one local transaction. */

import { newRecordId } from '../../../shared/record/schema.ts'
import { db, nowIso, writableDb, writeTransaction } from '../database/db.ts'
import type { RecordCanonImportResult } from '../record/record-api-client.ts'
import { applyRecordWriteAuthority } from '../record/record-write-authority.ts'
import { workerStoreWriteRefusal } from '../worker-store-write.ts'
import { nonCurrentCanonCollisionRefusal } from './canon-import-collision.ts'
import { type DocWriteSpace, readDocs } from './doc-authoritative-read.ts'
import { hostedDocClient } from './doc-hosted-client.ts'
import type { Doc } from './doc-read-store.ts'
import { getDocStore, listDocsStore } from './doc-read-store.ts'
import {
  assertLocalRevisionWrite,
  hasCanonImportHistory,
  insertLocalRevision,
} from './doc-revision-store.ts'
import {
  addSecretScanWarning,
  defaultDocSecretScanner,
  secretScanRefusal,
} from './doc-secret-scan.ts'
import { resolvedDocWriteIdentity } from './doc-write-identity.ts'

export type CanonImportRow = { slug: string; body: string }
type TitledCanonImportRow = CanonImportRow & { title: string }
export type LocalCanonImportAddress =
  | { kind: 'user'; owner: string }
  | { kind: 'project'; subject: string; projectId: string }
type CanonImportResult = RecordCanonImportResult & { writeWarnings?: string[] }
type MarkdownFence = { marker: '`' | '~'; length: number }

function canonDocAddress(address: LocalCanonImportAddress, row: CanonImportRow) {
  return {
    scope: 'canon',
    subject: address.kind === 'project' ? address.subject : null,
    slug: row.slug,
    body: row.body,
  }
}

function scanCanonImportRows(address: LocalCanonImportAddress, rows: CanonImportRow[]) {
  const scans = rows.map((row) => ({ row, outcome: defaultDocSecretScanner(row.body) }))
  const refusals = scans.flatMap(({ row, outcome }) =>
    outcome.status === 'found' ? [secretScanRefusal(canonDocAddress(address, row), outcome)] : [],
  )
  if (refusals.length > 0) throw new Error(refusals.join('\n'))
  return scans.find(({ outcome }) => outcome.status === 'unavailable')
}

function hostedProjectId(projectId: string): string {
  return db()
    .query<{ record_id: string }, [string]>('SELECT record_id FROM project WHERE record_id=?')
    .get(projectId)!.record_id
}

function localCanonImportResult(
  address: LocalCanonImportAddress,
  rows: TitledCanonImportRow[],
  current: Doc[],
): RecordCanonImportResult {
  return {
    rows: rows.map((row) => ({
      slug: row.slug,
      id: current.find((existing) => existing.slug === row.slug)?.record_id ?? newRecordId(),
      revisionId: newRecordId(),
    })),
    deletions: current
      .filter((row) => !rows.some((next) => next.slug === row.slug))
      .map((row) => ({
        slug: row.slug,
        id: row.record_id ?? newRecordId(),
        revisionId: newRecordId(),
      })),
    findings: [],
    bootstrap: !hasCanonImportHistory(address),
  }
}

function canonBodyStart(lines: string[]): number {
  if (lines[0]?.trim() !== '---') return 0
  const closingOffset = lines.slice(1).findIndex((line) => line.trim() === '---')
  return closingOffset === -1 ? lines.length : closingOffset + 2
}

function openingMarkdownFence(line: string): MarkdownFence | null {
  const opening = line.match(/^ {0,3}(`{3,}|~{3,})/)?.[1]
  if (!opening) return null
  return { marker: opening[0] as MarkdownFence['marker'], length: opening.length }
}

/** One live row per slug; a slug cached in several spaces resolves through the owner-space rule. */
function liveCanonBySlug(
  live: readonly Doc[],
  subject: string | null,
  owner: string | null,
): Map<string, Doc> {
  const bySlug = new Map<string, Doc>()
  const repeated = new Set<string>()
  for (const row of live) {
    if (bySlug.has(row.slug)) repeated.add(row.slug)
    bySlug.set(row.slug, row)
  }
  for (const slug of repeated) {
    const resolved = getDocStore('canon', subject, slug, owner)
    if (resolved?.status === 'current') bySlug.set(slug, resolved)
    else bySlug.delete(slug)
  }
  return bySlug
}

function closesMarkdownFence(line: string, fence: MarkdownFence): boolean {
  const closing = line.match(/^ {0,3}(`+|~+)\s*$/)?.[1]
  return closing?.[0] === fence.marker && closing.length >= fence.length
}

function canonHeadingTitle(line: string, slug: string): string | null {
  const heading = line.match(/^ {0,3}#{1,6}(?:[ \t]+|$)(.*)$/)
  if (!heading) return null
  const title = (heading[1] ?? '').replace(/[ \t]+#+[ \t]*$/, '').trim()
  return title || slug
}

/** Derives the display title for a canon row from its first prose heading. */
export function canonTitleFromBody(body: string, slug: string): string {
  const lines = body.split(/\r?\n/)
  let fence: MarkdownFence | null = null
  for (const line of lines.slice(canonBodyStart(lines))) {
    if (fence) {
      if (closesMarkdownFence(line, fence)) fence = null
      continue
    }

    fence = openingMarkdownFence(line)
    if (fence) {
      continue
    }

    const title = canonHeadingTitle(line, slug)
    if (title !== null) return title
  }
  return slug
}

function assertCurrentCanonRevision(row: Doc, current: string | null, isCreate: boolean): void {
  assertLocalRevisionWrite(
    {
      scope: 'canon',
      subject: row.subject,
      slug: row.slug,
      expectedRevision: row.revision ?? undefined,
    },
    current,
    isCreate,
  )
}

function cachedCanonLookup(subject: string | null, owner: string | null, selected?: DocWriteSpace) {
  const live = listDocsStore({ scope: 'canon', subject, owner, status: 'current' })
  const cached = selected
    ? new Map(live.map((doc) => [doc.record_id, doc]))
    : liveCanonBySlug(live, subject, owner)
  return (slug: string, id: string) => cached.get(selected ? id : slug)
}

export async function importCanon(input: {
  address: LocalCanonImportAddress
  rows: CanonImportRow[]
  reason: string
  author?: string
  selectedSpace?: DocWriteSpace
}): Promise<CanonImportResult> {
  const refusal = workerStoreWriteRefusal('document', 'importCanon', process.env)
  if (refusal) throw new Error(refusal)
  writableDb()
  const rows = input.rows.map((row) => ({
    ...row,
    title: canonTitleFromBody(row.body, row.slug),
  }))
  const unavailableSecretScan = scanCanonImportRows(input.address, rows)
  const identity = resolvedDocWriteIdentity(input)
  const subject = input.address.kind === 'project' ? input.address.subject : null
  const owner = input.address.kind === 'user' ? input.address.owner : null
  const projectId = input.address.kind === 'project' ? input.address.projectId : null
  const projectRecordId = projectId === null ? null : hostedProjectId(projectId)
  const allRows = await readDocs({ scope: 'canon', subject, owner }, undefined, input.selectedSpace)
  const collision = nonCurrentCanonCollisionRefusal({
    rows: allRows,
    desiredSlugs: rows.map((row) => row.slug),
    address: input.address,
  })
  if (collision) throw new Error(collision)
  const current = allRows.filter((row) => row.status === 'current')
  for (const row of current) {
    assertCurrentCanonRevision(row, row.revision, false)
  }
  const expectedRevisions = Object.fromEntries(
    current.flatMap((row) => (row.revision ? [[row.slug, row.revision]] : [])),
  )
  const hosted = await applyRecordWriteAuthority<RecordCanonImportResult>({
    local: () => localCanonImportResult(input.address, rows, current),
    hosted: async () =>
      (
        await hostedDocClient('canon', subject, {
          destinationSpaceId: input.selectedSpace?.spaceId,
        })
      ).importCanon({
        address:
          input.address.kind === 'user'
            ? { kind: 'user' }
            : {
                kind: 'project',
                subject: input.address.subject,
                projectId: projectRecordId!,
              },
        rows,
        expectedRevisions,
        reason: identity.reason,
        author: identity.author,
      }),
  })
  const written = writeTransaction(() => {
    const matching = cachedCanonLookup(subject, owner, input.selectedSpace)
    for (const row of current) {
      const existing = matching(row.slug, row.record_id)
      if (existing) assertCurrentCanonRevision(row, existing.revision, false)
    }
    const at = nowIso()
    for (const result of hosted.rows) {
      const row = rows.find(({ slug }) => slug === result.slug)!
      const existing = matching(row.slug, result.id)
      if (input.selectedSpace && existing?.slug !== result.slug) continue
      let stored: Doc
      if (existing) {
        db()
          .query('UPDATE doc SET title=?, body=?, delivery=?, updated_at=? WHERE record_id=?')
          .run(row.title, row.body, 'demand', at, existing.record_id)
        stored = { ...existing, title: row.title, body: row.body }
      } else {
        db()
          .query(
            `INSERT INTO doc
             (record_id,scope, subject, owner, project_record_id, slug, title, body, delivery, audiences, created_at, updated_at)
             VALUES (?,'canon',?,?,?, ?,?,?, 'demand','["technical"]',?,?)`,
          )
          .run(result.id, subject, owner, projectId, row.slug, row.title, row.body, at, at)
        stored = getDocStore('canon', subject, row.slug, owner)!
      }
      insertLocalRevision(stored, 'import', identity, at, result.revisionId)
    }
    for (const result of hosted.deletions) {
      const existing = matching(result.slug, result.id)
      if (existing?.slug !== result.slug) continue
      insertLocalRevision(existing, 'delete', identity, at, result.revisionId)
      db().query('DELETE FROM doc WHERE record_id=?').run(existing.record_id)
    }
    return hosted
  })
  return unavailableSecretScan?.outcome.status === 'unavailable'
    ? addSecretScanWarning(
        written,
        canonDocAddress(input.address, unavailableSecretScan.row),
        unavailableSecretScan.outcome,
      )
    : written
}
