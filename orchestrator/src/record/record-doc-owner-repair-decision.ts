// concern: record-doc-owner-repair-decision
/** Pure decision for moving one legacy project-less document to the personal space. */

import type { DocAudiences, DocForm, DocKind, DocStatus } from '../../../shared/docs.ts'
import type { DocDelivery } from '../doc/doc-write-allowed.ts'

export type RepairDoc = {
  id: string
  scope: string
  subject: string | null
  owner: string | null
  slug: string
  title: string
  body: string
  delivery: DocDelivery
  audiences: DocAudiences
  parentId: string | null
  position: number
  featured: boolean
  status: DocStatus
  kind: DocKind
  form: DocForm | null
  articleSubjectId: string | null
  relatedSubjectIds: string[]
  sourceFiles: string[]
  checkedAgainstCommit: string | null
  summary: string | null
  replacementSlug: string | null
  latestRevisionId: string | null
  deletedAt: string | null
}

export type DocOwnerRepairDecision =
  | { action: 'create-then-delete' }
  | { action: 'delete-existing-copy' }
  | { action: 'refuse'; reason: string }

function sameList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

export function sameRepairDocContent(left: RepairDoc, right: RepairDoc): boolean {
  return (
    left.title === right.title &&
    left.body === right.body &&
    left.delivery === right.delivery &&
    sameList(left.audiences, right.audiences) &&
    left.parentId === right.parentId &&
    left.position === right.position &&
    left.featured === right.featured &&
    left.status === right.status &&
    left.kind === right.kind &&
    left.form === right.form &&
    left.articleSubjectId === right.articleSubjectId &&
    sameList(left.relatedSubjectIds, right.relatedSubjectIds) &&
    sameList(left.sourceFiles, right.sourceFiles) &&
    left.checkedAgainstCommit === right.checkedAgainstCommit &&
    left.summary === right.summary &&
    left.replacementSlug === right.replacementSlug
  )
}

export function decideDocOwnerRepair(input: {
  source: RepairDoc
  liveChildren: number
  destination: RepairDoc | null
  canWriteSource: boolean
  canWriteDestination: boolean
}): DocOwnerRepairDecision {
  if (input.source.deletedAt !== null) return { action: 'refuse', reason: 'source is deleted' }
  if (input.source.parentId !== null) return { action: 'refuse', reason: 'source has a parent' }
  if (input.liveChildren > 0) return { action: 'refuse', reason: 'source has live children' }
  if (input.source.relatedSubjectIds.length > 0)
    return { action: 'refuse', reason: 'source has related subjects' }
  if (input.source.latestRevisionId === null)
    return { action: 'refuse', reason: 'source has no latest revision' }
  if (!input.canWriteSource)
    return { action: 'refuse', reason: 'missing write permission for the source space' }
  if (!input.canWriteDestination)
    return { action: 'refuse', reason: 'missing write permission for the personal space' }
  if (input.destination === null) return { action: 'create-then-delete' }
  if (!sameRepairDocContent(input.source, input.destination))
    return {
      action: 'refuse',
      reason: 'already exists in the personal space with different content',
    }
  return { action: 'delete-existing-copy' }
}
