// concern: hosted document restore
/** Locates or establishes the document row before restoring a revision on the record. */
import {
  hostedArticleWriteFields,
  localRevisionArticleFields,
  localRevisionArticleReferences,
} from './doc-article-fields.ts'
import type { Doc, DocRevision } from './doc-authoritative-read.ts'
import type { hostedDocClient } from './doc-hosted-client.ts'
import { hostedDocWriteIdentity, type resolvedDocWriteIdentity } from './doc-write-identity.ts'
import { type LocalDocTreeFields, localParentRecordId } from './local-doc-tree-service.ts'

export async function restoreHostedDocument(
  client: Awaited<ReturnType<typeof hostedDocClient>>,
  address: {
    scope: string
    subject: string | null
    slug: string
    owner: string | null
    projectName: string | null
  },
  state: {
    current: Doc | null
    revision: DocRevision
    tree: LocalDocTreeFields
    identity: ReturnType<typeof resolvedDocWriteIdentity>
    expectedRevision?: string
  },
) {
  const { scope, subject, slug, owner, projectName } = address
  const { current, revision, tree, identity, expectedRevision } = state
  let recordId = current?.record_id
  let hostedExpected = expectedRevision
  if (!recordId) {
    const listed = await client.listDocs({
      scope,
      subject,
      includeDeleted: true,
      limit: 100,
    })
    const match = listed.items.find(
      (row) =>
        String(row.slug) === slug &&
        (row.subject ?? null) === subject &&
        (row.owner ?? null) === owner,
    )
    recordId = match && typeof match.id === 'string' ? match.id : undefined
  }
  if (!recordId) {
    const created = await client.upsertDoc({
      scope,
      subject,
      owner,
      slug,
      title: revision.title,
      body: revision.body,
      delivery: revision.delivery,
      audiences: revision.audiences,
      parentRecordId: localParentRecordId({
        scope,
        subject,
        owner,
        parent_record_id: tree.parentId,
        parent_slug: tree.parentSlug,
      }),
      position: revision.position,
      featured: revision.featured,
      status: revision.status,
      kind: revision.kind,
      ...hostedArticleWriteFields(localRevisionArticleReferences(revision), {
        ...localRevisionArticleFields(revision),
      }),
      replacementSlug: revision.replacement_slug,
      projectName,
      ...hostedDocWriteIdentity(identity),
      op: 'restore',
    })
    recordId = created.id
    hostedExpected = created.revisionId
  }
  return client.restoreDoc(recordId, {
    revisionId: revision.record_id ?? recordId,
    ...hostedDocWriteIdentity(identity),
    expectedRevision: hostedExpected,
  })
}
