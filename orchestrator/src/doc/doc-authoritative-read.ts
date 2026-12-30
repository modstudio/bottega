// concern: authoritative-document-read
/** Routes operator document reads to their authoritative store. */

import type { Database } from 'bun:sqlite'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { type DocAudience, effectiveDocSummary } from '../../../shared/docs.ts'
import { hasRecordIdShape } from '../../../shared/record-id.ts'
import { parseRecordSpaceMemberships } from '../../../shared/record-space-membership.ts'
import { parseDocRevisionIdentifier } from '../identity/doc-revision-identity.ts'
import { projectByRecordId } from '../project/projects.ts'
import { recordApiClient } from '../record/record-api-client.ts'
import { checkCommandNamedSpace, commandSpaceIdentity } from '../record/record-command-space.ts'
import { applyRecordReadAuthority } from '../record/record-read-authority.ts'
import { resolveSubject } from '../subject/subjects.ts'
import {
  hostedDocClient,
  isMissingHostedDoc,
  listAllHostedDocs,
  readHostedDocReference,
} from './doc-hosted-client.ts'
import {
  type HostedDocRevision,
  hostedDocRevisionRead,
  mapHostedDocRevisions,
} from './doc-hosted-history.ts'
import {
  type Doc,
  type DocListFilters,
  type DocMetadata,
  type DocRevision,
  docForAudience,
  getDocForAudienceStore,
  getDocStore,
  listDocMetadataStore,
  listDocsStore,
} from './doc-read-store.ts'
import {
  readOwnedHostedDocRevision,
  unknownDocRevisionSpace,
} from './doc-revision-command-space.ts'
import {
  type CanonImportPlanAddress,
  currentDocRevision,
  diffStoredDocRevisions,
  getStoredDocRevision,
  hasCanonImportHistory,
  listStoredDocRevisions,
} from './doc-revision-store.ts'
import { docReadsAcrossReadableSpaces } from './doc-space-selection.ts'

export type AuthoritativeDocHistory = ReturnType<typeof hostedDocRevisionRead>
export type { Doc, DocRevision, DocRevisionMetadata } from './doc-read-store.ts'
export { docForAudience } from './doc-read-store.ts'
export type { DocListFilters }

type HostedRow = Record<string, unknown>
type HostedDocRow = { doc: Doc; row: HostedRow }
export type DocWriteSpace = { spaceId: string; slug: string }
export type DocWriteTarget = {
  doc: Doc | null
  spaceId: string | undefined
  spaceSlug?: string
  currentRevision?: string | null
  explicitSpace?: DocWriteSpace
}

/**
 * A hosted address has canon import history when any hosted canon row exists there,
 * including a removed row. This matches the record's revision check because every
 * hosted canon write records a revision.
 */
export function authoritativeCanonImportHistory(
  address: CanonImportPlanAddress,
  localHistory: () => boolean = () => hasCanonImportHistory(address),
  hostedHistory: () => Promise<boolean> = async () => {
    const subject = address.kind === 'project' ? address.subject : null
    const owner = address.kind === 'user' ? address.owner : null
    const client = await hostedDocClient('canon', subject)
    const page = await client.listDocs({
      scope: 'canon',
      subject,
      owner,
      includeDeleted: true,
      limit: 1,
    })
    return page.items.length > 0
  },
  readAuthority: (actions: {
    local(): boolean
    hosted(): Promise<boolean>
  }) => Promise<boolean> = applyRecordReadAuthority,
): Promise<boolean> {
  return readAuthority({
    local: localHistory,
    hosted: () => withReadRemedy(hostedHistory),
  })
}

export type ResolvedDocReference = {
  recordId: string
  scope: string
  subject: string | null
  slug: string
  projectName: string | null
  address: string
  updatedAt: string
}

function resolvedReference(row: Doc | HostedRow, projectName: string | null): ResolvedDocReference {
  const hosted = 'id' in row
  const scope = String(row.scope)
  const subject = row.subject == null ? null : String(row.subject)
  const slug = String(row.slug)
  return {
    recordId: String(hosted ? row.id : row.record_id),
    scope,
    subject,
    slug,
    projectName,
    address: `${scope}/${subject ?? '_'}/${slug}`,
    updatedAt: String(hosted ? row.updatedAt : row.updated_at),
  }
}

export function readDocReference(
  value: string,
  database: Database,
): Promise<ResolvedDocReference | null> {
  return applyRecordReadAuthority(
    {
      local: () => {
        const rows = listDocsStore({}, database)
        const row = hasRecordIdShape(value)
          ? rows.find(({ record_id }) => record_id === value)
          : rows.find(({ scope, subject, slug }) => `${scope}/${subject ?? '_'}/${slug}` === value)
        const projectName = row?.project_record_id
          ? (projectByRecordId(row.project_record_id, database)?.name ?? null)
          : null
        return row ? resolvedReference(row, projectName) : null
      },
      hosted: () =>
        withReadRemedy(async () => {
          try {
            const row = await readHostedDocReference(value)
            return resolvedReference(row, row.projectName == null ? null : String(row.projectName))
          } catch (cause) {
            if (isMissingHostedDoc(cause)) return null
            throw cause
          }
        }),
    },
    database,
  )
}

function resolvedFilters(filters: DocListFilters): DocListFilters {
  if (filters.articleSubject === undefined) return filters
  if (filters.scope !== 'project' || !filters.subject)
    throw new Error('article subject filter requires project scope and subject')
  return {
    ...filters,
    articleSubject: resolveSubject(filters.subject, filters.articleSubject).id,
  }
}

function docFromHosted(row: HostedRow, parentSlug: string | null): Doc {
  const body = String(row.body ?? '')
  return {
    record_id: String(row.id),
    scope: String(row.scope) as Doc['scope'],
    subject: row.subject == null ? null : String(row.subject),
    owner: row.owner == null ? null : String(row.owner),
    project_record_id: null,
    slug: String(row.slug),
    title: String(row.title),
    body,
    bodyTrimmed: row.bodyTrimmed === true,
    delivery: String(row.delivery) as Doc['delivery'],
    audiences: (row.audiences ?? ['technical']) as Doc['audiences'],
    featured: Boolean(row.featured),
    status: String(row.status ?? 'current') as Doc['status'],
    kind: String(row.kind ?? 'working') as Doc['kind'],
    form: (row.form ?? null) as Doc['form'],
    article_subject_id: (row.articleSubject as { id?: string } | null)?.id ?? null,
    articleSubject: (row.articleSubject ?? null) as Doc['articleSubject'],
    relatedSubjects: (row.relatedSubjects ?? []) as Doc['relatedSubjects'],
    sourceFiles: (row.sourceFiles ?? []) as string[],
    checkedAgainstCommit:
      row.checkedAgainstCommit == null ? null : String(row.checkedAgainstCommit),
    summary: row.summary == null ? null : String(row.summary),
    replacement_slug: row.replacementSlug == null ? null : String(row.replacementSlug),
    parent_record_id: row.parentId == null ? null : String(row.parentId),
    parent_slug: parentSlug,
    position: Number(row.position ?? 0),
    created_at: String(row.createdAt),
    updated_at: String(row.updatedAt),
    revision: row.latestRevisionId == null ? null : String(row.latestRevisionId),
  }
}

function hostedParentSlug(row: HostedRow, rowsById: Map<string, HostedRow>): string | null {
  if (row.parentId == null) return null
  const parent = rowsById.get(String(row.parentId))
  return parent ? String(parent.slug) : null
}

async function readHostedParent(
  row: HostedRow,
  fallback: Awaited<ReturnType<typeof hostedDocClient>>,
  filters: DocListFilters,
  database?: Database,
): Promise<HostedRow | null> {
  if (row.parentId == null) return null
  const space = hostedRowSpace(row)
  const client = space
    ? await hostedDocClient(filters.scope ?? 'global', filters.subject ?? null, {
        database,
        destinationSpaceId: space.id,
      })
    : fallback
  try {
    return await client.getDoc(String(row.parentId))
  } catch (cause) {
    if (isMissingHostedDoc(cause)) return null
    throw cause
  }
}

async function hostedDocRows(
  filters: DocListFilters,
  database?: Database,
  selectedSpace?: DocWriteSpace,
): Promise<HostedDocRow[]> {
  const client = await hostedDocClient(filters.scope ?? 'global', filters.subject ?? null, {
    database,
    destinationSpaceId: selectedSpace?.spaceId,
  })
  const acrossReadableSpaces =
    !selectedSpace &&
    docReadsAcrossReadableSpaces({
      scope: filters.scope,
      subject: filters.subject,
      owner: filters.owner,
    })
  const page = await listAllHostedDocs(client.listDocs, {
    scope: filters.scope,
    subject: filters.subject,
    slug: filters.slug,
    owner: filters.owner,
    audience: filters.audience as DocAudience | undefined,
    status: filters.status as Doc['status'] | undefined,
    delivery: filters.delivery,
    kind: filters.kind as Doc['kind'] | undefined,
    acrossReadableSpaces,
    frontmatterOnly: filters.frontmatterOnly,
  })
  if (page.unreadable.length)
    throw new Error(page.unreadable.map(({ id, reason }) => `${id}: ${reason}`).join('; '))
  const rowsById = new Map(page.items.map((row) => [String(row.id), row]))
  const missingParentRows = new Map(
    page.items
      .filter((row) => row.parentId != null && !rowsById.has(String(row.parentId)))
      .map((row) => [String(row.parentId), row]),
  )
  const missingParents = await Promise.all(
    [...missingParentRows.values()].map((row) => readHostedParent(row, client, filters, database)),
  )
  for (const parent of missingParents) if (parent) rowsById.set(String(parent.id), parent)
  const pairs = page.items.map((row) => ({
    doc: docFromHosted(row, hostedParentSlug(row, rowsById)),
    row,
  }))
  const rowsByDoc = new Map(pairs.map((pair) => [pair.doc, pair.row]))
  return filterAndOrderDocs(
    pairs.map(({ doc }) => doc),
    filters,
  ).map((doc) => ({ doc, row: rowsByDoc.get(doc)! }))
}

async function hostedRows(
  filters: DocListFilters,
  database?: Database,
  selectedSpace?: DocWriteSpace,
): Promise<Doc[]> {
  return (await hostedDocRows(filters, database, selectedSpace)).map(({ doc }) => doc)
}

function filterAndOrderDocs(rows: readonly Doc[], filters: DocListFilters): Doc[] {
  const match = filters.match?.toLocaleLowerCase()
  const body = filters.bodyMatch?.toLocaleLowerCase()
  const compareText = (left: string, right: string) =>
    Buffer.compare(Buffer.from(left), Buffer.from(right))
  const hasArticleSubject = (subject: Doc['articleSubject']) =>
    subject?.id === filters.articleSubject || subject?.name === filters.articleSubject
  return rows
    .filter((doc) => doc.owner === (filters.owner ?? null))
    .filter((doc) => !filters.delivery || doc.delivery === filters.delivery)
    .filter((doc) => !filters.scopes || filters.scopes.includes(doc.scope))
    .filter(
      (doc) =>
        !filters.articleSubject ||
        hasArticleSubject(doc.articleSubject) ||
        doc.relatedSubjects.some(hasArticleSubject),
    )
    .filter(
      (doc) =>
        !match ||
        [doc.title, doc.slug, doc.subject ?? ''].some((v) => v.toLocaleLowerCase().includes(match)),
    )
    .filter((doc) => !body || doc.body.toLocaleLowerCase().includes(body))
    .sort((a, b) =>
      filters.updatedAtOrder
        ? (filters.updatedAtOrder === 'asc' ? 1 : -1) * compareText(a.updated_at, b.updated_at) ||
          compareText(a.scope, b.scope) ||
          compareText(a.subject ?? '', b.subject ?? '') ||
          a.position - b.position ||
          compareText(a.title, b.title)
        : (filters.articleSubject
            ? Number(!hasArticleSubject(a.articleSubject)) -
              Number(!hasArticleSubject(b.articleSubject))
            : 0) ||
          compareText(a.scope, b.scope) ||
          compareText(a.subject ?? '', b.subject ?? '') ||
          a.position - b.position ||
          compareText(a.title, b.title),
    )
}

function hostedRowSpace(row: HostedRow): { id: string; label: string } | null {
  const id = row.spaceId ?? row.space_id
  if (id == null) return null
  const name = row.spaceName ?? row.space_name
  return { id: String(id), label: name == null ? String(id) : String(name) }
}

const DELETED_ADDRESS_PAGE_LIMIT = 100

async function hostedAddressPage(
  client: Awaited<ReturnType<typeof hostedDocClient>>,
  query: Parameters<Awaited<ReturnType<typeof hostedDocClient>>['listDocs']>[0],
  includeDeleted: boolean,
) {
  const live = await client.listDocs(query)
  if (!includeDeleted || live.items.length || live.unreadable?.length) return live

  const page = await client.listDocs({
    ...query,
    includeDeleted: true,
    limit: DELETED_ADDRESS_PAGE_LIMIT,
  })
  if (
    page.items.length + (page.unreadable?.length ?? 0) >= DELETED_ADDRESS_PAGE_LIMIT ||
    page.nextCursor
  )
    throw new Error(
      `the deleted document page is full for ${query.scope ?? '*'}/${query.subject ?? '_'}/${query.slug} (limit ${DELETED_ADDRESS_PAGE_LIMIT})`,
    )
  // The record orders by updated_at ascending, then by id.
  return { ...page, items: [...page.items].reverse() }
}

async function hostedSingleDoc(
  filters: DocListFilters & { slug: string },
  refuseSpaceDuplicates = false,
  selectedSpace?: DocWriteSpace,
  includeDeleted = false,
): Promise<{ doc: Doc | null; row: HostedRow | null }> {
  const client = await hostedDocClient(filters.scope ?? 'global', filters.subject ?? null, {
    destinationSpaceId: selectedSpace?.spaceId,
  })
  const acrossReadableSpaces =
    !selectedSpace &&
    docReadsAcrossReadableSpaces({
      scope: filters.scope,
      subject: filters.subject,
      owner: filters.owner,
    })
  const page = await hostedAddressPage(
    client,
    {
      scope: filters.scope,
      subject: filters.subject,
      slug: filters.slug,
      owner: filters.owner,
      audience: filters.audience as DocAudience | undefined,
      acrossReadableSpaces,
      limit: acrossReadableSpaces || (selectedSpace && filters.subject === undefined) ? 2 : 1,
    },
    includeDeleted,
  )
  if (page.unreadable?.length)
    throw new Error(page.unreadable.map(({ id, reason }) => `${id}: ${reason}`).join('; '))
  const docs = await Promise.all(
    page.items.map(async (row) => {
      const parent = await readHostedParent(row, client, filters)
      return docFromHosted(row, parent == null ? null : String(parent.slug))
    }),
  )
  const mismatched = docs.find(
    (doc) =>
      doc.slug !== filters.slug ||
      (filters.owner !== undefined && doc.owner !== filters.owner) ||
      (filters.subject !== undefined && doc.subject !== filters.subject),
  )
  if (mismatched) {
    throw new Error(
      `the hosted record API ignored the document filter for ${filters.scope ?? '*'}/${filters.subject ?? '_'}/${filters.slug}; deploy the hosted API, then retry`,
    )
  }
  if (filters.subject === undefined) {
    const subjects = [...new Set(docs.map(({ subject }) => subject ?? '_'))]
    if (subjects.length > 1)
      throw new Error(
        `several ${filters.scope} docs ${JSON.stringify(filters.slug)} match subjects: ${subjects.join(', ')}; pass subject`,
      )
  }
  if (refuseSpaceDuplicates && acrossReadableSpaces && page.items.length > 1) {
    const spaces = page.items.map(hostedRowSpace)
    if (spaces.some((space) => space === null))
      throw new Error(
        `several ${filters.scope} docs ${JSON.stringify(filters.slug)} match in readable spaces; pass --space <slug> to select one`,
      )
    const memberships = parseRecordSpaceMemberships((await recordApiClient().whoami()).memberships)
    const slugs = new Map(memberships.map(({ spaceId, slug }) => [spaceId, slug]))
    const distinct = [
      ...new Map(spaces.map((space) => [space!.id, slugs.get(space!.id) ?? space!.label])).values(),
    ]
    if (distinct.length > 1)
      throw new Error(
        `several ${filters.scope} docs ${JSON.stringify(filters.slug)} match spaces: ${distinct.join(', ')}; retry with ${distinct.map((slug) => `--space ${slug}`).join(' or ')}`,
      )
  }
  return { doc: docs[0] ?? null, row: page.items[0] ?? null }
}

function withReadRemedy<T>(read: () => Promise<T>): Promise<T> {
  return read().catch((error) => {
    const cause = error instanceof Error ? error.message : String(error)
    throw new Error(
      `hosted documents could not be read: ${cause}; run ${PLATFORM_SLUG} record whoami to verify sign-in, or retry when the hosted record is reachable`,
    )
  })
}

export function readDocs(
  filters: DocListFilters = {},
  database?: Database,
  selectedSpace?: DocWriteSpace,
): Promise<Doc[]> {
  if (selectedSpace) return withReadRemedy(() => hostedRows(filters, database, selectedSpace))
  const { frontmatterOnly: _frontmatterOnly, ...localFilters } = filters
  const actions = {
    local: () => listDocsStore(resolvedFilters(localFilters), database),
    hosted: () => withReadRemedy(() => hostedRows(filters, database)),
  }
  return database
    ? applyRecordReadAuthority<Doc[]>(actions, database)
    : applyRecordReadAuthority<Doc[]>(actions)
}

export function readDocsForWrite(
  filters: DocListFilters = {},
  database?: Database,
  selected?: DocWriteSpace,
): Promise<DocWriteTarget[]> {
  if (selected)
    return readDocs(filters, database, selected).then((docs) =>
      docs.map((doc) => ({
        doc,
        explicitSpace: selected,
        spaceId: selected.spaceId,
        spaceSlug: selected.slug,
        currentRevision: doc.revision,
      })),
    )
  const { frontmatterOnly: _frontmatterOnly, ...localFilters } = filters
  const actions = {
    local: () =>
      listDocsStore(resolvedFilters(localFilters), database).map((doc) => ({
        doc,
        spaceId: undefined,
        currentRevision: doc.revision,
      })),
    hosted: () =>
      withReadRemedy(async () =>
        (await hostedDocRows(filters, database)).map(({ doc, row }) => {
          const space = hostedRowSpace(row)
          return {
            doc,
            spaceId: space?.id,
            currentRevision: String(row.latestRevisionId ?? row.latest_revision_id ?? '') || null,
            ...(space ? { spaceSlug: space.label } : {}),
          }
        }),
      ),
  }
  return database
    ? applyRecordReadAuthority<DocWriteTarget[]>(actions, database)
    : applyRecordReadAuthority<DocWriteTarget[]>(actions)
}

export async function readDocMetadata(
  filters: DocListFilters = {},
  selectedSpace?: DocWriteSpace,
): Promise<DocMetadata[]> {
  if (selectedSpace) return (await readDocs(filters, undefined, selectedSpace)).map(hostedMetadata)
  return applyRecordReadAuthority({
    local: () => listDocMetadataStore(resolvedFilters(filters)),
    hosted: () => withReadRemedy(async () => (await hostedRows(filters)).map(hostedMetadata)),
  })
}

function hostedMetadata({
  body,
  created_at: _created,
  delivery: _delivery,
  owner: _owner,
  project_record_id: _project,
  article_subject_id: _article,
  ...doc
}: Doc): DocMetadata {
  return { ...doc, bytes: Buffer.byteLength(body), ...effectiveDocSummary(doc.summary, body) }
}

export async function readSelectedDocTarget(
  scope: string,
  subject: string | null | undefined,
  slug: string,
  owner: string | null,
  selectedSpace: DocWriteSpace,
  includeDeleted = false,
): Promise<DocWriteTarget> {
  const { doc } = await withReadRemedy(() =>
    hostedSingleDoc({ scope, subject, slug, owner }, false, selectedSpace, includeDeleted),
  )
  return {
    doc,
    explicitSpace: selectedSpace,
    spaceId: selectedSpace.spaceId,
    spaceSlug: selectedSpace.slug,
    currentRevision: doc?.revision ?? null,
  }
}

export function readDoc(
  scope: string,
  subject: string | null | undefined,
  slug: string,
  owner: string | null = null,
  options: { refuseSpaceDuplicates?: boolean; selectedSpace?: DocWriteSpace } = {},
): Promise<Doc | null> {
  return applyRecordReadAuthority<Doc | null>({
    local: () => getDocStore(scope, subject, slug, owner),
    hosted: () =>
      withReadRemedy(
        async () =>
          (
            await hostedSingleDoc(
              {
                scope,
                ...(subject !== undefined ? { subject } : {}),
                slug,
                owner,
              },
              options.refuseSpaceDuplicates,
              options.selectedSpace,
            )
          ).doc,
      ),
  })
}

const SUBJECT_REQUIRED_WRITE_SCOPES = new Set(['project', 'agent', 'job', 'stack', 'resume'])

export async function readDocForWrite(
  scope: string,
  subject: string | null | undefined,
  slug: string,
  owner: string | null = null,
  selectedSpace?: DocWriteSpace,
): Promise<DocWriteTarget> {
  if (subject === undefined && SUBJECT_REQUIRED_WRITE_SCOPES.has(scope))
    throw new Error(`${scope} document writes require --subject`)
  return applyRecordReadAuthority<DocWriteTarget>({
    local: () => {
      const doc = getDocStore(scope, subject, slug, owner)
      return {
        doc,
        spaceId: undefined,
        currentRevision:
          doc?.revision ??
          (subject === undefined ? null : currentDocRevision(scope, subject, slug, owner)),
      }
    },
    hosted: async () => {
      const result = await withReadRemedy(() =>
        hostedSingleDoc(
          { scope, ...(subject !== undefined ? { subject } : {}), slug, owner },
          true,
          selectedSpace,
        ),
      )
      const space = result.row ? hostedRowSpace(result.row) : null
      return {
        doc: result.doc,
        spaceId: selectedSpace?.spaceId ?? space?.id,
        currentRevision: result.doc?.revision ?? null,
        ...(selectedSpace?.slug || space?.label
          ? { spaceSlug: selectedSpace?.slug ?? space!.label }
          : {}),
      }
    },
  })
}

export function readDocForAudience(
  scope: string,
  subject: string | null | undefined,
  slug: string,
  audience: DocAudience,
  owner: string | null = null,
): Promise<Doc | null> {
  return applyRecordReadAuthority({
    local: () => getDocForAudienceStore(scope, subject, slug, audience, owner),
    hosted: () =>
      withReadRemedy(async () => {
        const { doc } = await hostedSingleDoc({
          scope,
          ...(subject !== undefined ? { subject } : {}),
          slug,
          owner,
          audience,
        })
        return doc ? docForAudience(doc, audience, `${scope}/${subject ?? '_'}/${slug}`) : null
      }),
  })
}

export function readDocRevisions(
  scope: string,
  subject: string | null,
  slug: string,
  owner: string | null = null,
) {
  return applyRecordReadAuthority({
    local: () => listStoredDocRevisions(scope, subject, slug, owner),
    hosted: () =>
      withReadRemedy(
        async () => (await hostedRevisionRead(scope, subject, slug, owner))?.revisions ?? [],
      ),
  })
}

export function readDocRevision(
  revisionId: string,
  owner: string | null = null,
  scope = 'global',
  subject: string | null = null,
): Promise<DocRevision | null> {
  return applyRecordReadAuthority({
    local: () => getStoredDocRevision(revisionId, owner),
    hosted: () =>
      withReadRemedy(async () => {
        const revision = await (await hostedDocClient(scope, subject)).getDocRevision(revisionId)
        const mapped = mapHostedDocRevisions([revision])[0] ?? null
        return mapped?.owner === owner ? mapped : null
      }),
  })
}

export function readOwnedDocRevision(
  database: Database,
  id: string,
  owner: string | null,
  requested: string,
) {
  return applyRecordReadAuthority(
    {
      local: async () => {
        const revision = getStoredDocRevision(id, owner)
        if (!revision) return null
        const row = database
          .query<{ space_id: string | null }, [string | null]>(
            'SELECT space_id FROM doc WHERE record_id=?',
          )
          .get(revision.doc_record_id)
        if (!row?.space_id) throw unknownDocRevisionSpace()
        await checkCommandNamedSpace(row.space_id, requested)
        return revision
      },
      hosted: async () =>
        readOwnedHostedDocRevision(
          id,
          owner,
          requested,
          (await commandSpaceIdentity()).memberships,
        ),
    },
    database,
  )
}

async function hostedRevisionRead(
  scope: string,
  subject: string | null,
  slug: string,
  owner: string | null,
  selectedSpace?: DocWriteSpace,
): Promise<AuthoritativeDocHistory | null> {
  const { doc } = await hostedSingleDoc(
    { scope, subject, slug, owner },
    false,
    selectedSpace,
    Boolean(selectedSpace),
  )
  if (!doc) return null
  const revisions = (await (
    await hostedDocClient(scope, subject, { destinationSpaceId: selectedSpace?.spaceId })
  ).listRevisions(doc.record_id)) as HostedDocRevision[]
  return hostedDocRevisionRead(revisions)
}

export function readDocHistory(
  scope: string,
  subject: string | null,
  slug: string,
  owner: string | null = null,
  selectedSpace?: DocWriteSpace,
): Promise<AuthoritativeDocHistory | null> {
  if (selectedSpace)
    return withReadRemedy(() => hostedRevisionRead(scope, subject, slug, owner, selectedSpace))
  return applyRecordReadAuthority({
    local: () => {
      const revisions = listStoredDocRevisions(scope, subject, slug, owner)
      if (!revisions.length) return null
      const resolve = (identifier: string) => {
        const parsed = parseDocRevisionIdentifier(identifier)
        return (
          (parsed.kind === 'record-id'
            ? revisions.find(({ record_id }) => record_id === parsed.recordId)
            : revisions.find(({ number }) => number === parsed.number)
          )?.record_id ?? identifier
        )
      }
      return {
        revisions,
        resolve,
        revision(identifier: string) {
          const revision = getStoredDocRevision(resolve(identifier), owner)
          if (!revision) throw new Error(`no document revision ${JSON.stringify(identifier)}`)
          return { ...revision, authorName: null }
        },
        diff(a: string | undefined, b: string | undefined) {
          const ordered = revisions.map(({ record_id }) => record_id)
          const left = a ? resolve(a) : ordered[1]
          const right = b ? resolve(b) : ordered[0]
          if (!left || !right)
            throw new Error('doc diff needs two revisions; this address has fewer than two')
          return diffStoredDocRevisions(left, right, owner)
        },
      }
    },
    hosted: () => withReadRemedy(() => hostedRevisionRead(scope, subject, slug, owner)),
  })
}
