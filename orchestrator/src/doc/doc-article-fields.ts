/** Resolves and validates article fields for a local document write. */

import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  type DocAudiences,
  type DocForm,
  type DocKind,
  type DocStatus,
  normalizeDocCheckedAgainstCommit,
  normalizeDocSourceFiles,
} from '../../../shared/docs.ts'
import type { CanonLintInputCollector } from '../canon/canon-files.ts'
import type { CanonRow } from '../canon/canon-hydrate.ts'
import { listHostedCommandSubjects } from '../subject/subject-client.ts'
import { resolveHostedSubject } from '../subject/subject-match.ts'
import { resolveSubject } from '../subject/subjects.ts'
import type { ContextTaskIdentity } from './doc-context-write.ts'
import type { DocGenerator } from './doc-generator.ts'
import type { Doc, DocRevision } from './doc-read-store.ts'
import {
  articleCreateRequirementsRefusal,
  articleFieldRefusal,
  type CanonWriteTree,
  refuseArticleDelivery,
} from './doc-write-allowed.ts'

export type DocWriteContext = {
  author?: string
  reason: string
  canonSet?: CanonRow[]
  allowCanonBootstrap?: boolean
  canonRemovalDecision?: 'already-decided-next-set'
  expectedRevision?: string
  canonTree?: CanonWriteTree
  collectCanonLintInput?: CanonLintInputCollector
  generator?: DocGenerator
  contextTask?: ContextTaskIdentity
}

export type DocWriteInput = {
  scope: string
  subject: string | null
  owner?: string | null
  slug: string
  title: string
  body: string
  delivery?: 'inject' | 'demand'
  audiences?: DocAudiences
  parentSlug?: string | null
  position?: number
  featured?: boolean
  status?: DocStatus
  kind?: DocKind
  form?: DocForm | null
  articleSubject?: string | null
  relatedSubjects?: string[]
  sourceFiles?: string[]
  checkedAgainstCommit?: string | null
  summary?: string | null
  replacementSlug?: string | null
} & DocWriteContext

type ArticleFieldInput = {
  scope?: string
  audiences?: unknown
  form?: DocForm | null
  articleSubject?: string | null
  relatedSubjects?: string[]
  sourceFiles?: string[]
  checkedAgainstCommit?: string | null
  summary?: string | null
}

function resolveArticleAttachment(
  projectName: string | null,
  existingIds: Set<string>,
  reference: string,
  hosted: Awaited<ReturnType<typeof listHostedCommandSubjects>> | undefined,
) {
  if (!projectName) throw new Error('article fields may be set only on project documents')
  const row = hosted
    ? resolveHostedSubject(projectName, reference, hosted)
    : resolveSubject(projectName, reference)
  if (row.retiredAt && !existingIds.has(row.id)) {
    throw new Error(
      `subject "${reference}" is retired; cleared by: ${PLATFORM_SLUG} doc subject list ${projectName}`,
    )
  }
  return { id: row.id, name: row.name }
}

function resolveSummary(input: ArticleFieldInput, prior: Doc | null): string | null {
  if (input.summary === undefined) return prior?.summary ?? null
  return input.summary
}

export async function resolveDocArticleFields(
  input: ArticleFieldInput & Pick<DocWriteInput, 'scope' | 'subject' | 'slug'>,
  prior: Doc | null,
  kind: DocKind,
  projectName: string | null,
  spaceId?: string,
) {
  const existingIds = new Set([
    ...(prior?.articleSubject ? [prior.articleSubject.id] : []),
    ...(prior?.relatedSubjects.map(({ id }) => id) ?? []),
  ])
  const hosted =
    spaceId && projectName && (input.articleSubject != null || input.relatedSubjects?.length)
      ? await listHostedCommandSubjects(projectName, spaceId, true)
      : undefined
  const resolveAttachment = (reference: string) =>
    resolveArticleAttachment(projectName, existingIds, reference, hosted)
  const articleSubject =
    input.articleSubject === undefined
      ? (prior?.articleSubject ?? null)
      : input.articleSubject === null
        ? null
        : resolveAttachment(input.articleSubject)
  const relatedSubjects =
    input.relatedSubjects === undefined
      ? (prior?.relatedSubjects ?? [])
      : input.relatedSubjects.map(resolveAttachment)
  const form = input.form === undefined ? (prior?.form ?? null) : input.form
  const sourceFiles =
    input.sourceFiles === undefined
      ? (prior?.sourceFiles ?? [])
      : normalizeDocSourceFiles(input.sourceFiles)
  const checkedAgainstCommit =
    input.checkedAgainstCommit === undefined
      ? (prior?.checkedAgainstCommit ?? null)
      : input.checkedAgainstCommit === null
        ? null
        : normalizeDocCheckedAgainstCommit(input.checkedAgainstCommit)
  const summary = resolveSummary(input, prior)
  const refusal = articleFieldRefusal({
    scope: input.scope,
    kind,
    form,
    ownSubjectId: articleSubject?.id ?? null,
    relatedSubjectIds: relatedSubjects.map(({ id }) => id),
    sourceFiles,
    checkedAgainstCommit,
  })
  if (refusal) throw new Error(refusal)
  const createRefusal = !prior ? articleCreateRequirementsRefusal({ ...input, kind }) : null
  if (createRefusal) throw new Error(createRefusal)
  return { form, articleSubject, relatedSubjects, sourceFiles, checkedAgainstCommit, summary }
}

export function hostedArticleWriteFields(
  input: ArticleFieldInput,
  fields: Awaited<ReturnType<typeof resolveDocArticleFields>>,
) {
  return {
    ...(input.form !== undefined ? { form: fields.form } : {}),
    ...(input.articleSubject !== undefined
      ? { articleSubjectId: fields.articleSubject?.id ?? null }
      : {}),
    ...(input.relatedSubjects !== undefined
      ? { relatedSubjectIds: fields.relatedSubjects.map(({ id }) => id) }
      : {}),
    ...(input.sourceFiles !== undefined ? { sourceFiles: fields.sourceFiles } : {}),
    ...(input.checkedAgainstCommit !== undefined
      ? { checkedAgainstCommit: fields.checkedAgainstCommit }
      : {}),
    ...(input.summary !== undefined ? { summary: fields.summary } : {}),
  }
}

export function hostedDocWriteFields(
  input: DocWriteInput,
  fields: Awaited<ReturnType<typeof resolveDocArticleFields>>,
) {
  return { ...hostedArticleWriteFields(input, fields), generator: input.generator }
}

export function assertLocalArticleDelivery(
  input: DocWriteInput,
  delivery: 'inject' | 'demand',
  kind: DocKind,
): void {
  const refusal = refuseArticleDelivery({ ...input, delivery, kind })
  if (refusal) throw new Error(refusal)
}

export function localRevisionArticleFields(revision: DocRevision) {
  return {
    form: revision.form,
    articleSubject: revision.articleSubject,
    relatedSubjects: revision.relatedSubjects,
    sourceFiles: revision.sourceFiles,
    checkedAgainstCommit: revision.checkedAgainstCommit,
    summary: revision.summary,
  }
}

export function localRevisionArticleReferences(revision: DocRevision) {
  return {
    form: revision.form,
    articleSubject: revision.articleSubject?.id ?? null,
    relatedSubjects: revision.relatedSubjects.map(({ id }) => id),
    sourceFiles: revision.sourceFiles,
    checkedAgainstCommit: revision.checkedAgainstCommit,
    summary: revision.summary,
  }
}
