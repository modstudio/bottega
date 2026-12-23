// concern: record-cache
/** Pulls hosted docs and verdicts into the local offline cache. Must not know CLI presentation. */
import type { Database } from 'bun:sqlite'
import { normalizeDocAudiences } from '../../../shared/docs.ts'
import { newRecordId } from '../../../shared/record/schema.ts'
import { recordApiConfigured } from '../../../shared/record-api-url.ts'
import { RECORD_ACTIVE_SPACE_REMEDY } from '../../../shared/record-remedies.ts'
import { parseRecordSpaceMemberships } from '../../../shared/record-space-membership.ts'
import { db, nowIso, writeTransaction } from '../database/db.ts'
import { tolerantDelete } from '../database/tolerant-delete.ts'
import { encodeStoredDocAudiences } from '../doc/doc-audiences-codec.ts'
import { declaredRecordSpace } from '../project/declared-record-space.ts'
import { projects } from '../project/projects.ts'
import { rememberActiveRecordSpace } from '../project-space.ts'
import { rememberPersonalRecordSpace, rememberProjectSpace } from '../project-space-cache.ts'
import { applySubjectRecord } from '../subject/subjects.ts'
import { recordApiClient, recordApiClientInjected } from './record-api-client.ts'
import type { RecordIdentity } from './record-auth.ts'
import {
  deleteCursor,
  docsCursorKey,
  readCursor,
  readRecordCursor,
  subjectsCursorKey,
  writeCursor,
  writeRecordCursor,
} from './record-cache-cursor.ts'
import {
  type DocApplyOutcome,
  type DocDeferrals,
  type DocPullResult,
  hasDocDeferrals,
  recordCacheDocReferencedSubjects,
  type SubjectDeferrals,
} from './record-cache-doc-deferrals.ts'
import {
  emptyRecordCachePullResult,
  type KeysetResult,
  pullRecordCacheFeed,
} from './record-cache-feed.ts'
import { pullLensCatalogue } from './record-cache-lens.ts'
import {
  recordCacheSpaceOwnsAddress,
  recordCacheSpaceOwnsSubject,
} from './record-cache-ownership.ts'
import { pullPortCatalogue } from './record-cache-port.ts'
import { pullProjectRegister } from './record-cache-projects.ts'
import { pullWorkflowCatalogue } from './record-cache-workflow.ts'
import { decodeRecordCursor, encodeRecordCursor, type RecordCursor } from './record-cursor.ts'
import { recordDocList } from './record-doc-list-shape.ts'
import { projectRecordDestination } from './record-project-destination.ts'
import { pullRoutingPool } from './record-routing-pool.ts'
import { rememberSignedInRecordUser } from './record-session.ts'

const DOCS_CURSOR = 'record_docs_cursor'
const SCORES_CURSOR = 'record_scores_cursor'

/**
 * `spaces` is what every non-doc family pulls (active space plus project destinations).
 * `docSpaces` is what the doc family pulls (personal space plus project destinations).
 */
export function recordCacheSpaces(
  identity: RecordIdentity,
  local: Database,
): {
  spaces: string[]
  docSpaces: string[]
  projectSpaces: Map<string, string | null>
} {
  if (!identity.activeSpaceId) return { spaces: [], docSpaces: [], projectSpaces: new Map() }
  const memberships = parseRecordSpaceMemberships(identity.memberships)
  const spaces = new Set([identity.activeSpaceId])
  const docSpaces = new Set(identity.personalSpaceId ? [identity.personalSpaceId] : [])
  const projectSpaces = new Map<string, string | null>()
  for (const project of [...projects(undefined, local), ...projects({ retired: true }, local)]) {
    const destination = projectRecordDestination(
      project.name,
      declaredRecordSpace(project.settings),
      memberships,
    )
    if ('refused' in destination) {
      projectSpaces.set(project.name, null)
      continue
    }
    projectSpaces.set(project.name, destination.spaceId)
    spaces.add(destination.spaceId)
    docSpaces.add(destination.spaceId)
  }
  return { spaces: [...spaces], docSpaces: [...docSpaces], projectSpaces }
}

function applyDocPage(
  local: Database,
  items: Record<string, unknown>[],
  ownership: {
    pullingSpaceId: string
    personalSpaceId: string | null
    projectSpaces: ReadonlyMap<string, string | null>
  },
  unresolvedParents: Map<string, string>,
  subjectDeferrals: SubjectDeferrals,
): { docs: number; skippedDocs: number; cursor?: RecordCursor } {
  let docs = 0
  let skippedDocs = 0
  let cursor: RecordCursor | undefined
  for (const item of items) {
    const owned = recordCacheSpaceOwnsAddress({
      scope: String(item.scope),
      subject: item.subject == null ? null : String(item.subject),
      ...ownership,
    })
    if (owned) {
      const applied = applyDoc(
        local,
        item,
        unresolvedParents,
        subjectDeferrals,
        ownership.pullingSpaceId,
      )
      resolveRememberedParents(local, unresolvedParents)
      if (applied !== 'deferred') docs++
    } else {
      skippedDocs++
    }
    if (typeof item.updatedAt === 'string' && typeof item.id === 'string')
      cursor = { at: item.updatedAt, id: item.id }
  }
  return { docs, skippedDocs, cursor }
}

/** The one unscoped docs cursor of an older release belongs to the space that release pulled. */
function readDocsCursorAdoptingLegacy(
  local: Database,
  spaceId: string,
  legacyCursorSpaceId: string,
): RecordCursor | undefined {
  const cursorKey = docsCursorKey(spaceId)
  let cursor = readRecordCursor(local, cursorKey, true)
  if (spaceId === legacyCursorSpaceId && cursor === undefined) {
    const legacy = readCursor(local, DOCS_CURSOR)
    if (legacy !== undefined) {
      writeCursor(local, cursorKey, legacy)
      cursor = readRecordCursor(local, cursorKey, true)
      deleteCursor(local, DOCS_CURSOR)
    }
  }
  return cursor
}

async function pullDocsForSpace(
  local: Database,
  input: {
    spaceId: string
    legacyCursorSpaceId: string
    personalSpaceId: string | null
    projectSpaces: ReadonlyMap<string, string | null>
  } & DocDeferrals,
): Promise<{ docs: number; skippedDocs: number; cursorKey: string; cursor?: RecordCursor }> {
  const cursorKey = docsCursorKey(input.spaceId)
  let cursor = readDocsCursorAdoptingLegacy(local, input.spaceId, input.legacyCursorSpaceId)
  let docs = 0
  let skippedDocs = 0
  const client = recordApiClient()
  let requestCursor = cursor ? encodeRecordCursor(cursor) : undefined
  let cursorFrozen = false
  for (;;) {
    const page = await client.listDocs(
      {
        cursor: requestCursor,
        includeDeleted: true,
        limit: 100,
      },
      { destinationSpaceId: input.spaceId },
    )
    const unreadable = page.unreadable ?? []
    for (const row of unreadable)
      console.warn(`unreadable hosted document ${row.id}: ${row.reason}`)
    writeTransaction(() => {
      const applied = applyDocPage(
        local,
        page.items,
        {
          pullingSpaceId: input.spaceId,
          personalSpaceId: input.personalSpaceId,
          projectSpaces: input.projectSpaces,
        },
        input.unresolvedParents,
        input.subjectDeferrals,
      )
      docs += applied.docs
      skippedDocs += applied.skippedDocs
      if (!cursorFrozen) {
        if (page.endCursor) cursor = decodeRecordCursor(page.endCursor)
        else if (unreadable.length === 0) cursor = applied.cursor ?? cursor
      }
      if (cursor && !hasDocDeferrals(input)) writeRecordCursor(local, cursorKey, cursor)
    }, local)
    if (unreadable.length > 0) cursorFrozen = true
    if (!page.nextCursor) break
    requestCursor = page.nextCursor
  }
  return { docs, skippedDocs, cursorKey, cursor }
}

async function pullDocs(
  local: Database,
  identity: RecordIdentity,
  spaces: readonly string[],
  projectSpaces: ReadonlyMap<string, string | null>,
): Promise<DocPullResult> {
  let docs = 0
  let skippedDocs = 0
  const cursors = new Map<string, RecordCursor>()
  const unresolvedParents = new Map<string, string>()
  const subjectDeferrals: SubjectDeferrals = new Map()
  for (const spaceId of spaces) {
    const pulled = await pullDocsForSpace(local, {
      spaceId,
      legacyCursorSpaceId: identity.activeSpaceId as string,
      personalSpaceId: identity.personalSpaceId ?? null,
      projectSpaces,
      unresolvedParents,
      subjectDeferrals,
    })
    docs += pulled.docs
    skippedDocs += pulled.skippedDocs
    if (pulled.cursor) cursors.set(pulled.cursorKey, pulled.cursor)
  }
  if (!hasDocDeferrals({ unresolvedParents, subjectDeferrals }))
    for (const [key, cursor] of cursors) writeRecordCursor(local, key, cursor)
  return { docs, skippedDocs, unresolvedParents, subjectDeferrals }
}

async function pullRecordCacheKeysets(
  local: Database = db(),
  suppliedIdentity?: RecordIdentity,
  requestedSpaces?: readonly string[],
): Promise<{ result: KeysetResult } & DocDeferrals> {
  const hasMeta = local
    .query<{ n: number }, []>(
      "SELECT 1 AS n FROM sqlite_master WHERE type='table' AND name='schema_meta'",
    )
    .get()
  if (!hasMeta)
    return {
      result: emptyRecordCachePullResult(),
      unresolvedParents: new Map(),
      subjectDeferrals: new Map(),
    }
  const client = recordApiClient()
  const identity = suppliedIdentity ?? (await client.whoami())
  if (!identity.activeSpaceId) throw new Error(RECORD_ACTIVE_SPACE_REMEDY)
  rememberSignedInRecordUser(identity.user, local)
  rememberActiveRecordSpace(local, identity.activeSpaceId)
  if (identity.personalSpaceId) rememberPersonalRecordSpace(local, identity.personalSpaceId)
  let cache = recordCacheSpaces(identity, local)
  const within = (set: readonly string[]) =>
    requestedSpaces ? set.filter((space) => requestedSpaces.includes(space)) : [...set]
  const spaces = within(cache.spaces)
  const projectRegister = await pullProjectRegister(local, spaces, client)
  cache = recordCacheSpaces(identity, local)
  const pulledSubjects = await pullSubjects(
    local,
    spaces,
    cache.projectSpaces,
    identity.activeSpaceId,
  )
  const pulledDocs = await pullDocs(local, identity, within(cache.docSpaces), cache.projectSpaces)
  const lensCatalogue = await pullLensCatalogue(local, spaces)
  const workflowPull = await pullWorkflowCatalogue(local, spaces)
  const portPull = await pullPortCatalogue(local, spaces)
  for (const [project, spaceId] of cache.projectSpaces)
    if (
      spaceId === null ||
      (workflowPull.completedSpaces.has(spaceId) && portPull.completedSpaces.has(spaceId))
    )
      rememberProjectSpace(local, project, spaceId)
  let scores = 0
  let scoreCursor = readCursor(local, SCORES_CURSOR)
  for (;;) {
    const page = await client.listScores({ updatedSince: scoreCursor, limit: 100 })
    if (!page.items.length) break
    writeTransaction(() => {
      for (const item of page.items) {
        applyScore(local, item)
        scores++
        if (typeof item.updatedAt === 'string') scoreCursor = item.updatedAt
      }
      if (scoreCursor) writeCursor(local, SCORES_CURSOR, scoreCursor)
    }, local)
    if (!page.nextCursor) break
  }
  const routingPool = await pullRoutingPool(local, spaces)
  return {
    result: {
      docs: pulledDocs.docs,
      skippedDocs: pulledDocs.skippedDocs,
      ...pulledSubjects,
      scores,
      lensCatalogue,
      workflowCatalogue: workflowPull.count,
      portCatalogue: portPull.count,
      projectRegister,
      routingPool,
    },
    unresolvedParents: pulledDocs.unresolvedParents,
    subjectDeferrals: pulledDocs.subjectDeferrals,
  }
}

async function pullSubjects(
  local: Database,
  spaces: readonly string[],
  projectSpaces: ReadonlyMap<string, string | null>,
  activeSpaceId: string,
): Promise<{ subjects: number; skippedSubjects: number }> {
  const client = recordApiClient()
  let subjects = 0
  let skippedSubjects = 0
  for (const spaceId of spaces) {
    const cursorKey = subjectsCursorKey(spaceId)
    let cursor = readRecordCursor(local, cursorKey)
    let requestCursor = cursor ? encodeRecordCursor(cursor) : undefined
    for (;;) {
      const page = await client.listProjectSubjects(
        {
          includeRetired: true,
          order: 'updated',
          cursor: requestCursor,
          limit: 100,
        },
        { destinationSpaceId: spaceId },
      )
      if (!page.items.length) break
      writeTransaction(() => {
        for (const row of page.items) {
          if (!recordCacheSpaceOwnsSubject(row.project, spaceId, projectSpaces)) {
            skippedSubjects++
          } else {
            applySubjectRecord(row, local, spaceId)
            subjects++
          }
          cursor = { at: row.updatedAt, id: row.id }
        }
        if (page.endCursor) cursor = decodeRecordCursor(page.endCursor)
        if (cursor) writeRecordCursor(local, cursorKey, cursor)
      }, local)
      if (!page.nextCursor) break
      requestCursor = page.nextCursor
    }
  }
  return { subjects, skippedSubjects }
}

function resolveRememberedParents(local: Database, unresolved: Map<string, string>): void {
  for (const [childRecordId, parentRecordId] of unresolved) {
    if (
      !local.query('SELECT 1 FROM doc WHERE record_id=?').get(childRecordId) ||
      !local.query('SELECT 1 FROM doc WHERE record_id=?').get(parentRecordId)
    )
      continue
    local
      .query('UPDATE doc SET parent_record_id=? WHERE record_id=?')
      .run(parentRecordId, childRecordId)
    unresolved.delete(childRecordId)
  }
}

function pulledDocLifecycle(item: Record<string, unknown>): {
  status: string
  kind: string
  replacementSlug: string | null
} {
  // Records from before lifecycle and kind fields existed use the local schema defaults.
  return {
    status: item.status == null ? 'current' : String(item.status),
    kind: item.kind == null ? 'working' : String(item.kind),
    replacementSlug: item.replacementSlug == null ? null : String(item.replacementSlug),
  }
}

function pulledDocAudiences(item: Record<string, unknown>): string {
  const values = Array.isArray(item.audiences)
    ? item.audiences.map(String)
    : [item.audience == null ? 'technical' : String(item.audience)]
  return encodeStoredDocAudiences(normalizeDocAudiences(values))
}

function pulledDocArticleFields(
  local: Database,
  item: Record<string, unknown>,
  recordId: string,
  subjectDeferrals: SubjectDeferrals,
) {
  const { articleSubjectId, relatedSubjectIds } = recordCacheDocReferencedSubjects(item, recordId)
  const decodedSourceFiles = recordDocList(item.sourceFiles, {
    document: recordId,
    column: 'doc.source_files',
    optional: true,
  })
  if (decodedSourceFiles.unwrapped)
    console.warn(`unwrapped hosted document JSON string list: ${recordId} doc.source_files`)
  const sourceFiles = decodedSourceFiles.values.map(String)
  const checkedAgainstCommit =
    item.checkedAgainstCommit == null ? null : String(item.checkedAgainstCommit)
  const summary = item.summarySource === 'written' ? String(item.summary) : null
  const missing = new Set(
    [articleSubjectId, ...relatedSubjectIds].filter(
      (id): id is string => id !== null && !local.query('SELECT 1 FROM subject WHERE id=?').get(id),
    ),
  )
  if (missing.size) {
    subjectDeferrals.set(recordId, missing)
    return null
  }
  subjectDeferrals.delete(recordId)
  return { articleSubjectId, relatedSubjectIds, sourceFiles, checkedAgainstCommit, summary }
}

function syncPulledDocRelatedSubjects(
  local: Database,
  recordId: string,
  relatedSubjectIds: string[],
): void {
  local.query('DELETE FROM doc_related_subject WHERE doc_record_id=?').run(recordId)
  for (const id of relatedSubjectIds)
    local
      .query('INSERT INTO doc_related_subject (record_id,doc_record_id,subject_id) VALUES (?,?,?)')
      .run(newRecordId(), recordId, id)
}

function pulledDocParentId(local: Database, parentRecordId: string | null): string | null {
  if (parentRecordId == null) return null
  return local.query('SELECT 1 FROM doc WHERE record_id=?').get(parentRecordId)
    ? parentRecordId
    : null
}

const hostedDocUpdateIdentity = (spaceId: string | undefined, recordId: string) => [
  spaceId ?? null,
  recordId,
]
const hostedDocInsertIdentity = (recordId: string, spaceId: string | undefined) => [
  recordId,
  spaceId ?? null,
]

function deletePulledDoc(
  local: Database,
  recordId: string,
  unresolvedParents: Map<string, string>,
  subjectDeferrals: SubjectDeferrals,
): void {
  unresolvedParents.delete(recordId)
  subjectDeferrals.delete(recordId)
  local.query('DELETE FROM doc WHERE record_id=?').run(recordId)
}

function refusePulledDocAddressCollision(
  local: Database,
  recordId: string,
  scope: string,
  subject: string | null,
  owner: string | null,
  slug: string,
  hostedSpaceId: string | undefined,
): void {
  const byAddress = local
    .query<{ record_id: string }, [string, string | null, string | null, string, string | null]>(
      'SELECT record_id FROM doc WHERE scope=? AND subject IS ? AND owner IS ? AND slug=? AND space_id IS ?',
    )
    .get(scope, subject, owner, slug, hostedSpaceId ?? null)
  if (byAddress) {
    throw new Error(
      `hosted document UUID ${recordId} collides with local document UUID ${byAddress.record_id} at ${scope}/${subject ?? '_'}/${slug}`,
    )
  }
}

function applyDoc(
  local: Database,
  item: Record<string, unknown>,
  unresolvedParents: Map<string, string>,
  subjectDeferrals: SubjectDeferrals,
  hostedSpaceId?: string,
): DocApplyOutcome {
  const recordId = String(item.id)
  const deletedAt = item.deletedAt == null ? null : String(item.deletedAt)
  if (deletedAt) {
    deletePulledDoc(local, recordId, unresolvedParents, subjectDeferrals)
    return 'deleted'
  }
  const scope = String(item.scope)
  const subject = item.subject == null ? null : String(item.subject)
  const owner = item.owner == null ? null : String(item.owner)
  const slug = String(item.slug)
  const title = String(item.title)
  const body = String(item.body)
  const delivery = String(item.delivery)
  // A record that predates the tree fields omits them; such a document is technical and a root.
  const audiences = pulledDocAudiences(item)
  const position = item.position == null ? 0 : Number(item.position)
  const featured = item.featured == null ? false : Boolean(item.featured)
  const { status, kind, replacementSlug } = pulledDocLifecycle(item)
  const form = item.form == null ? null : String(item.form)
  const articleFields = pulledDocArticleFields(local, item, recordId, subjectDeferrals)
  if (!articleFields) return 'deferred'
  const { articleSubjectId, relatedSubjectIds, sourceFiles, checkedAgainstCommit, summary } =
    articleFields
  const parentRecordId = item.parentId == null ? null : String(item.parentId)
  const parentId = pulledDocParentId(local, parentRecordId)
  if (parentRecordId && parentId == null) unresolvedParents.set(recordId, parentRecordId)
  else unresolvedParents.delete(recordId)
  const updatedAt = String(item.updatedAt ?? nowIso())
  const createdAt = String(item.createdAt ?? updatedAt)
  const existing = local.query('SELECT 1 FROM doc WHERE record_id=?').get(recordId)
  if (existing) {
    local
      .query(
        'UPDATE doc SET title=?, body=?, delivery=?, audiences=?, parent_record_id=?, position=?, featured=?, status=?, kind=?, form=?, article_subject_id=?, source_files=?, checked_against_commit=?, summary=?, replacement_slug=?, updated_at=?, subject=?, owner=?, space_id=COALESCE(?,space_id) WHERE record_id=?',
      )
      .run(
        title,
        body,
        delivery,
        audiences,
        parentId,
        position,
        featured,
        status,
        kind,
        form,
        articleSubjectId,
        JSON.stringify(sourceFiles),
        checkedAgainstCommit,
        summary,
        replacementSlug,
        updatedAt,
        subject,
        owner,
        ...hostedDocUpdateIdentity(hostedSpaceId, recordId),
      )
    syncPulledDocRelatedSubjects(local, recordId, relatedSubjectIds)
    return 'applied'
  }
  refusePulledDocAddressCollision(local, recordId, scope, subject, owner, slug, hostedSpaceId)
  local
    .query(
      `INSERT INTO doc (scope, subject, owner, project_record_id, slug, title, body, delivery, audiences, parent_record_id, position, featured, status, kind, form, article_subject_id, source_files, checked_against_commit, summary, replacement_slug, created_at, updated_at, record_id, space_id)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      scope,
      subject,
      owner,
      null,
      slug,
      title,
      body,
      delivery,
      audiences,
      parentId,
      position,
      featured,
      status,
      kind,
      form,
      articleSubjectId,
      JSON.stringify(sourceFiles),
      checkedAgainstCommit,
      summary,
      replacementSlug,
      createdAt,
      updatedAt,
      ...hostedDocInsertIdentity(recordId, hostedSpaceId),
    )
  syncPulledDocRelatedSubjects(local, recordId, relatedSubjectIds)
  return 'applied'
}

function deleteDocRecord(local: Database, recordId: string): boolean {
  return tolerantDelete(local.query('DELETE FROM doc WHERE record_id=?'), recordId)
}

function prepareDocSpacePurge(local: Database, spaceId: string): void {
  local
    .query(
      `DELETE FROM doc_related_subject
       WHERE doc_record_id IN (SELECT record_id FROM doc WHERE space_id=?)
          OR subject_id IN (SELECT id FROM subject WHERE space_id=?)`,
    )
    .run(spaceId, spaceId)
}

function purgeDocSpace(local: Database, spaceId: string): number {
  let progress = true
  while (progress) {
    progress = false
    const ids = local
      .query<{ record_id: string }, [string]>('SELECT record_id FROM doc WHERE space_id=?')
      .all(spaceId)
    for (const { record_id } of ids) if (deleteDocRecord(local, record_id)) progress = true
  }
  deleteCursor(local, docsCursorKey(spaceId))
  deleteCursor(local, subjectsCursorKey(spaceId))
  return local
    .query<{ n: number }, [string]>('SELECT COUNT(*) AS n FROM doc WHERE space_id=?')
    .get(spaceId)!.n
}

function applyScore(local: Database, item: Record<string, unknown>): void {
  const runId = String(item.runId)
  const localRun = local
    .query<{ record_id: string }, [string]>('SELECT record_id FROM run WHERE record_id=?')
    .get(runId)
  if (!localRun) return
  if (Object.hasOwn(item, 'evidenceExcluded')) {
    local
      .query('UPDATE run SET evidence_excluded=? WHERE record_id=?')
      .run(item.evidenceExcluded == null ? null : String(item.evidenceExcluded), localRun.record_id)
  }
  if (item.delivery == null) return
  local
    .query(
      `INSERT INTO score (record_id, run_record_id, delivery, quality, fidelity, note, scored_at, scored_by)
       VALUES (?,?,?,?,?,?,?,?)
       ON CONFLICT(run_record_id) DO UPDATE SET delivery=excluded.delivery, quality=excluded.quality,
         fidelity=excluded.fidelity, note=excluded.note, scored_at=excluded.scored_at`,
    )
    .run(
      newRecordId(),
      localRun.record_id,
      String(item.delivery),
      item.quality == null ? null : String(item.quality),
      item.fidelity == null ? null : String(item.fidelity),
      item.note == null ? null : String(item.note),
      String(item.scoredAt ?? nowIso()),
      String(item.scoredBy ?? 'record'),
    )
}

export async function pullRecordCache(local: Database = db(), suppliedIdentity?: RecordIdentity) {
  if (!recordApiConfigured() && !recordApiClientInjected() && !suppliedIdentity)
    return emptyRecordCachePullResult()
  return pullRecordCacheFeed(local, suppliedIdentity, {
    cacheSpaces: recordCacheSpaces,
    pullKeysets: pullRecordCacheKeysets,
    pullDocs,
    pullSubjects,
    applyDoc,
    deleteDoc: deleteDocRecord,
    prepareDocSpacePurge,
    purgeDocSpace,
    applyScore,
  })
}
