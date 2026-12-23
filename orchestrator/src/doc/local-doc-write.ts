// concern: local-document-write-execution
/**
 * Executes local-authoritative document mutations and commits document results locally.
 * Knows the local document and revision stores; must not know hosted transport, write gates, or CLI.
 */

import type {
  DocArticleSubject,
  DocAudiences,
  DocForm,
  DocKind,
  DocStatus,
} from '../../../shared/docs.ts'
import { newRecordId } from '../../../shared/record/schema.ts'
import { db, nowIso, writeTransaction } from '../database/db.ts'
import { decodeStoredDocAudiences, encodeStoredDocAudiences } from './doc-audiences-codec.ts'
import { localDocRecordId } from './doc-local-resolver.ts'
import type { Doc } from './doc-read-store.ts'
import {
  assertLocalRevisionWrite,
  currentDocRevision,
  insertLocalRevision,
} from './doc-revision-store.ts'
import type { DocRevisionOp } from './doc-write-allowed.ts'

type WriteIdentity = { author: string; reason: string; session: string | null }
export type DocCommitRevisionPolicy = 'enforce' | 'record-accepted'
type Address = {
  scope: string
  subject: string | null
  owner: string | null
  slug: string
}

const LATEST_REVISION_SQL =
  '(SELECT r.record_id FROM doc_revision r WHERE r.doc_record_id=d.record_id ORDER BY r.number DESC LIMIT 1)'

function getDoc(input: Address): Doc | null {
  const recordId = localDocRecordId(db(), input)
  if (!recordId) return null
  const row = db()
    .query(
      `SELECT d.*, p.slug AS parent_slug, ${LATEST_REVISION_SQL} AS revision FROM doc d LEFT JOIN doc p ON p.record_id=d.parent_record_id WHERE d.record_id=?`,
    )
    .get(recordId) as
    | (Omit<
        Doc,
        | 'audiences'
        | 'articleSubject'
        | 'relatedSubjects'
        | 'sourceFiles'
        | 'checkedAgainstCommit'
        | 'summary'
      > & {
        featured: boolean | number
        audiences: string
        source_files: string
        checked_against_commit: string | null
        summary: string | null
      })
    | null
  return row
    ? {
        ...row,
        audiences: decodeStoredDocAudiences(row.audiences),
        featured: Boolean(row.featured),
        articleSubject: row.article_subject_id
          ? (db()
              .query<{ id: string; name: string }, [string]>(
                'SELECT id,name FROM subject WHERE id=?',
              )
              .get(row.article_subject_id) ?? null)
          : null,
        relatedSubjects: row.record_id
          ? db()
              .query<{ id: string; name: string }, [string]>(
                'SELECT s.id,s.name FROM doc_related_subject r JOIN subject s ON s.id=r.subject_id WHERE r.doc_record_id=? ORDER BY s.position,s.id',
              )
              .all(row.record_id)
          : [],
        sourceFiles: JSON.parse(row.source_files ?? '[]'),
        checkedAgainstCommit: row.checked_against_commit,
        summary: row.summary,
      }
    : null
}

type SetInput = Address & {
  projectId: string | null
  title: string
  body: string
  delivery: 'inject' | 'demand'
  audiences: DocAudiences
  parentId: string | null
  position: number
  featured?: boolean
  status?: DocStatus
  kind?: DocKind
  form?: DocForm | null
  articleSubject?: DocArticleSubject | null
  relatedSubjects?: DocArticleSubject[]
  sourceFiles?: string[]
  checkedAgainstCommit?: string | null
  summary?: string | null
  replacementSlug?: string | null
  expectedRevision?: string
  requestedOp?: Extract<DocRevisionOp, 'import'>
  identity: WriteIdentity
}

export function executeLocalDocSet(input: SetInput & { prior: Doc | null }): Doc {
  return commitDocSet({
    ...input,
    recordId: input.prior?.record_id ?? newRecordId(),
    revisionId: newRecordId(),
    revisionPolicy: 'enforce',
  })
}

export function commitDocSet(
  input: SetInput & {
    recordId: string
    revisionId: string
    revisionPolicy: DocCommitRevisionPolicy
  },
): Doc {
  return writeTransaction(() => {
    const existing = getDoc(input)
    if (input.revisionPolicy === 'enforce') {
      assertLocalRevisionWrite(input, existing?.revision ?? null, existing === null)
    }
    const at = nowIso()
    if (existing) {
      db()
        .query(
          'UPDATE doc SET project_record_id=?, title=?, body=?, delivery=?, audiences=?, parent_record_id=?, position=?, featured=?, status=?, kind=?, form=?, article_subject_id=?, source_files=?, checked_against_commit=?, summary=?, replacement_slug=?, updated_at=? WHERE record_id=?',
        )
        .run(
          input.projectId,
          input.title,
          input.body,
          input.delivery,
          encodeStoredDocAudiences(input.audiences),
          input.parentId,
          input.position,
          input.featured ?? false,
          input.status ?? 'current',
          input.kind ?? existing.kind,
          input.form ?? null,
          input.articleSubject?.id ?? null,
          JSON.stringify(input.sourceFiles ?? []),
          input.checkedAgainstCommit ?? null,
          input.summary ?? null,
          input.replacementSlug ?? null,
          at,
          existing.record_id,
        )
    } else {
      db()
        .query(
          `INSERT INTO doc (record_id, scope, subject, owner, project_record_id, slug, title, body, delivery, audiences, parent_record_id, position, featured, status, kind, form, article_subject_id, source_files, checked_against_commit, summary, replacement_slug, created_at, updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          input.recordId,
          input.scope,
          input.subject,
          input.owner,
          input.projectId,
          input.slug,
          input.title,
          input.body,
          input.delivery,
          encodeStoredDocAudiences(input.audiences),
          input.parentId,
          input.position,
          input.featured ?? false,
          input.status ?? 'current',
          input.kind ?? 'working',
          input.form ?? null,
          input.articleSubject?.id ?? null,
          JSON.stringify(input.sourceFiles ?? []),
          input.checkedAgainstCommit ?? null,
          input.summary ?? null,
          input.replacementSlug ?? null,
          at,
          at,
        )
    }
    db().query('DELETE FROM doc_related_subject WHERE doc_record_id=?').run(input.recordId)
    for (const subject of input.relatedSubjects ?? []) {
      db()
        .query(
          'INSERT INTO doc_related_subject (record_id,doc_record_id,subject_id) VALUES (?,?,?)',
        )
        .run(newRecordId(), input.recordId, subject.id)
    }
    const doc = getDoc(input)!
    insertLocalRevision(
      doc,
      input.requestedOp ?? (existing ? 'set' : 'create'),
      input.identity,
      at,
      input.revisionId,
    )
    return getDoc(input)!
  })
}

type RemoveInput = Address & { expectedRevision?: string; identity: WriteIdentity }

export function executeLocalDocRemove(input: RemoveInput & { doc: Doc }): boolean {
  newRecordId()
  return commitDocRemove({ ...input, revisionId: newRecordId(), revisionPolicy: 'enforce' })
}

export function commitDocRemove(
  input: RemoveInput & { revisionId: string; revisionPolicy: DocCommitRevisionPolicy },
): boolean {
  return writeTransaction(() => {
    const existing = getDoc(input)
    if (!existing) throw new Error(`no ${input.scope} doc "${input.slug}"`)
    if (input.revisionPolicy === 'enforce') {
      assertLocalRevisionWrite(input, existing.revision, false)
    }
    const at = nowIso()
    insertLocalRevision(existing, 'delete', input.identity, at, input.revisionId)
    // Preserve the deletion snapshot before removing its live parent. The declared SET NULL
    // action then records that this historical revision no longer has a live document row.
    db().query('DELETE FROM doc WHERE record_id=?').run(existing.record_id)
    return true
  })
}

type ConsumeInput = Address & {
  body: string
  consumedAt: string
  expectedRevision?: string
  identity: WriteIdentity
}

export function executeLocalDocConsume(input: ConsumeInput & { doc: Doc }): Doc & {
  already_consumed: false
} {
  return commitDocConsume({
    ...input,
    recordId: input.doc.record_id ?? newRecordId(),
    revisionId: newRecordId(),
    revisionPolicy: 'enforce',
  })
}

export function commitDocConsume(
  input: ConsumeInput & {
    recordId: string
    revisionId: string
    revisionPolicy: DocCommitRevisionPolicy
  },
): Doc & { already_consumed: false } {
  return writeTransaction(() => {
    const existing = getDoc(input)
    if (!existing) throw new Error(`no ${input.scope} doc "${input.slug}"`)
    if (input.revisionPolicy === 'enforce') {
      assertLocalRevisionWrite(input, existing.revision, false)
    }
    db()
      .query('UPDATE doc SET body=?, updated_at=? WHERE record_id=?')
      .run(input.body, input.consumedAt, existing.record_id)
    const result = getDoc(input)!
    insertLocalRevision(result, 'consume', input.identity, input.consumedAt, input.revisionId)
    return { ...getDoc(input)!, already_consumed: false }
  })
}

type RestoreInput = Address & {
  projectId: string | null
  title: string
  body: string
  delivery: 'inject' | 'demand'
  audiences: DocAudiences
  parentId: string | null
  position: number
  featured?: boolean
  status?: DocStatus
  kind?: DocKind
  form?: DocForm | null
  articleSubject?: DocArticleSubject | null
  relatedSubjects?: DocArticleSubject[]
  sourceFiles?: string[]
  checkedAgainstCommit?: string | null
  summary?: string | null
  replacementSlug?: string | null
  expectedRevision?: string
  identity: WriteIdentity
}

export function executeLocalDocRestore(
  input: RestoreInput & { liveRecordId: string | null | undefined },
): Doc {
  return commitDocRestore({
    ...input,
    recordId: input.liveRecordId ?? newRecordId(),
    revisionId: newRecordId(),
    revisionPolicy: 'enforce',
  })
}

export function commitDocRestore(
  input: RestoreInput & {
    recordId: string
    revisionId: string
    revisionPolicy: DocCommitRevisionPolicy
  },
): Doc {
  return writeTransaction(() => {
    const existing = getDoc(input)
    if (input.revisionPolicy === 'enforce') {
      assertLocalRevisionWrite(
        input,
        currentDocRevision(input.scope, input.subject, input.slug, input.owner),
        false,
      )
    }
    const at = nowIso()
    if (existing) {
      db()
        .query(
          'UPDATE doc SET project_record_id=?, title=?, body=?, delivery=?, audiences=?, parent_record_id=?, position=?, featured=?, status=?, kind=?, form=?, article_subject_id=?, source_files=?, checked_against_commit=?, summary=?, replacement_slug=?, updated_at=? WHERE record_id=?',
        )
        .run(
          input.projectId,
          input.title,
          input.body,
          input.delivery,
          encodeStoredDocAudiences(input.audiences),
          input.parentId,
          input.position,
          input.featured ?? false,
          input.status ?? 'current',
          input.kind ?? existing.kind,
          input.form ?? null,
          input.articleSubject?.id ?? null,
          JSON.stringify(input.sourceFiles ?? []),
          input.checkedAgainstCommit ?? null,
          input.summary ?? null,
          input.replacementSlug ?? null,
          at,
          existing.record_id,
        )
    } else {
      db()
        .query(
          `INSERT INTO doc (record_id, scope, subject, owner, project_record_id, slug, title, body, delivery, audiences, parent_record_id, position, featured, status, kind, form, article_subject_id, source_files, checked_against_commit, summary, replacement_slug, created_at, updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          input.recordId,
          input.scope,
          input.subject,
          input.owner,
          input.projectId,
          input.slug,
          input.title,
          input.body,
          input.delivery,
          encodeStoredDocAudiences(input.audiences),
          input.parentId,
          input.position,
          input.featured ?? false,
          input.status ?? 'current',
          input.kind ?? 'working',
          input.form ?? null,
          input.articleSubject?.id ?? null,
          JSON.stringify(input.sourceFiles ?? []),
          input.checkedAgainstCommit ?? null,
          input.summary ?? null,
          input.replacementSlug ?? null,
          at,
          at,
        )
    }
    db().query('DELETE FROM doc_related_subject WHERE doc_record_id=?').run(input.recordId)
    for (const subject of input.relatedSubjects ?? []) {
      db()
        .query(
          'INSERT INTO doc_related_subject (record_id,doc_record_id,subject_id) VALUES (?,?,?)',
        )
        .run(newRecordId(), input.recordId, subject.id)
    }
    const doc = getDoc(input)!
    insertLocalRevision(doc, 'restore', input.identity, at, input.revisionId)
    return getDoc(input)!
  })
}
