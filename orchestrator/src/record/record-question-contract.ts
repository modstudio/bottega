// concern: hosted-question-contract
/** Declares validated direct question commands and reads. */

import { z } from 'zod'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import type { RecordChangeCursor } from '../../../shared/record/record-changes.ts'

const id = z.string().uuid()
const stamp = z.string().datetime()
const nullableText = z.string().nullable()
const nullableId = id.nullable()
export const QUESTION_JSON_FIELDS = [
  'options',
  'typedOptions',
  'criteria',
  'levels',
  'jevProbabilities',
] as const
type QuestionJsonField = (typeof QUESTION_JSON_FIELDS)[number]
export function questionJsonFieldStructuredMessage(field: QuestionJsonField): string {
  return `${field} must be a structured JSON value, not a string; pass the array or object itself, not its JSON encoding`
}
const nullableJsonValue = (field: QuestionJsonField) =>
  z
    .unknown()
    .nullable()
    .refine((value) => typeof value !== 'string', {
      message: questionJsonFieldStructuredMessage(field),
    })
const questionJsonFieldSchemas = Object.fromEntries(
  QUESTION_JSON_FIELDS.map((field) => [field, nullableJsonValue(field)]),
) as Record<QuestionJsonField, ReturnType<typeof nullableJsonValue>>

export function assertQuestionJsonFieldsStructured(
  question: Record<(typeof QUESTION_JSON_FIELDS)[number], unknown>,
): void {
  for (const field of QUESTION_JSON_FIELDS) {
    if (typeof question[field] === 'string')
      throw new Error(questionJsonFieldStructuredMessage(field))
  }
}

export const questionIntentSchema = z.enum([
  'ask',
  'import',
  'restore',
  'answer',
  'close',
  'file',
  'link',
  'overturn',
  'relay',
  'abandon',
])
export type QuestionIntent = z.infer<typeof questionIntentSchema>
export type QuestionLiveIntent = Exclude<QuestionIntent, 'import'>

export const questionAuditSchema = z.object({
  action: z.string().min(1),
  actorSession: nullableText,
  at: stamp,
  reason: nullableText,
})

// Question text stays permissive here because imports, restores, and mutations carry stored rows;
// writeRecordQuestionTransaction applies the intent-aware refusal before a hosted write.
const questionSnapshotSchema = z.object({
  id,
  number: z.number().int().positive().nullable().default(null),
  runId: nullableId,
  workflowKey: nullableText,
  workflowTaskId: nullableId,
  workflowCursorRecordId: nullableId,
  flowStep: z.object({ ordinal: z.number().int().positive(), slug: z.string().min(1) }).optional(),
  projectId: nullableId,
  machineId: id,
  revision: z.number().int().positive(),
  askedAt: stamp,
  question: z.string(),
  options: questionJsonFieldSchemas.options,
  recommendation: nullableText,
  why: nullableText,
  askedVia: nullableText,
  kind: nullableText,
  typedOptions: questionJsonFieldSchemas.typedOptions,
  criteria: questionJsonFieldSchemas.criteria,
  levels: questionJsonFieldSchemas.levels,
  answer: nullableText,
  answerValue: nullableText,
  answerBasis: nullableText,
  answeredAt: stamp.nullable(),
  answeredBy: nullableText,
  answeredByName: nullableText,
  answeredByKind: nullableText,
  answererKind: nullableText,
  answerChannel: nullableText,
  answerOverrideCode: nullableText.optional(),
  jevPick: nullableText,
  jevConfidence: z.number().nullable(),
  jevProbabilities: questionJsonFieldSchemas.jevProbabilities,
  jevModel: nullableText,
  jevInputTokens: z.number().int().nullable(),
  jevError: nullableText,
  jevAgreed: z.number().int().nullable(),
  jevQuestionVersion: z.number().int().nullable(),
  jevFits: z.number().nullable(),
  jevOrderFlipped: z.number().int().nullable(),
  awaitingOperatorAt: stamp.nullable(),
  relayedBy: nullableText,
  overturnedAt: stamp.nullable(),
  overturnedBy: nullableText,
  overturnedByName: nullableText,
  overturnReason: nullableText,
  replacement: nullableText,
  filedAs: nullableText,
  filedRef: nullableText,
  filedRecordId: nullableId,
  filedLabel: nullableText,
  filedAt: stamp.nullable(),
  closedAt: stamp.nullable(),
  closeReason: nullableText,
  withheldFields: z.array(z.string()).default([]),
  createdAt: stamp,
  updatedAt: stamp,
  workflowStepOrdinal: z.number().int().nullable().optional(),
  workflowStepSlug: nullableText.optional(),
})

export const questionWriteSchema = z.object({
  requestId: id,
  question: questionSnapshotSchema,
  audit: questionAuditSchema,
})
export const questionImportSchema = z.object({
  requestId: id,
  question: questionSnapshotSchema,
  audits: z.array(questionAuditSchema.extend({ id })).default([]),
})
export type QuestionWriteBody = z.infer<typeof questionWriteSchema>
export type QuestionImportBody = z.infer<typeof questionImportSchema>
export type QuestionIntentBody = QuestionWriteBody | QuestionImportBody
// `applied` means the request is reflected in the stored row; `replayed` means
// this call matched an earlier request and wrote nothing.
export const questionWriteResultSchema = z.object({
  id,
  number: z.number().int().positive(),
  revision: z.number().int().positive(),
  applied: z.boolean(),
  replayed: z.boolean().optional(),
})
export type QuestionWriteResult = z.infer<typeof questionWriteResultSchema>

export class RecordQuestionError extends Error {
  status: 404 | 409 | 422
  readonly code: string | null
  constructor(message: string, status: 404 | 409 | 422, code: string | null = null) {
    super(message)
    this.name = 'RecordQuestionError'
    this.status = status
    this.code = code
  }
}

const questionChangedAfterLocalRefusal = {
  message: 'changedAfter is served only on a hosted install',
  remedy: `retry without changedAfter; local rulings polling uses \`${PLATFORM_SLUG} question ruling list --changed-after\``,
} as const
export const questionChangedAfterRefusal = {
  message: 'changedAfter is served only for hosted rulings reads',
  remedy: 'retry this read without changedAfter, or use the rulings read for change-feed polling',
  local: questionChangedAfterLocalRefusal,
} as const

const readLimit = z.coerce.number().int().positive().max(100).optional()
const changedAfter = z.string().min(1).optional()
export const QUESTION_ID_LIST_LIMIT = 100
const questionIdList = z.preprocess(
  (value) => (typeof value === 'string' ? value.split(',').filter(Boolean) : value),
  z.array(id).min(1).max(QUESTION_ID_LIST_LIMIT),
)
export const unboundedQuestionRulingsRefusal = {
  message: 'unbounded question ruling history reads are refused',
  remedy:
    'use by-id, by-number, for-run, for-runs, for-session, open-for-cursors, open-for-tasks, or unlinked-workflow for a targeted read; otherwise page rulings with limit and changedAfter',
} as const
export class UnboundedQuestionRulingsError extends Error {
  readonly remedy = unboundedQuestionRulingsRefusal.remedy

  constructor() {
    super(unboundedQuestionRulingsRefusal.message)
    this.name = 'UnboundedQuestionRulingsError'
  }
}
export const questionReadSchema = z.discriminatedUnion('read', [
  z.object({ read: z.literal('inbox'), limit: readLimit, changedAfter }),
  z.object({ read: z.literal('waiting'), limit: readLimit, changedAfter }),
  z.object({
    read: z.literal('open-for-session'),
    sessionId: z.string().min(1, 'sessionId is required'),
    limit: readLimit,
    changedAfter,
  }),
  z.object({
    read: z.literal('rulings'),
    kind: z.enum(['workflow', 'run', 'all']).default('all'),
    since: stamp.optional(),
    limit: readLimit,
    changedAfter,
  }),
  z.object({
    read: z.literal('task-rulings'),
    projectId: id,
    taskId: id,
    limit: readLimit,
    changedAfter,
  }),
  z.object({ read: z.literal('projects'), limit: readLimit, changedAfter }),
  z.object({
    read: z.literal('by-id'),
    ids: questionIdList,
    limit: readLimit,
    changedAfter,
  }),
  z.object({ read: z.literal('for-run'), runId: id, limit: readLimit, changedAfter }),
  z.object({ read: z.literal('for-runs'), runIds: questionIdList, limit: readLimit, changedAfter }),
  z.object({
    read: z.literal('for-session'),
    sessionId: z.string().min(1, 'sessionId is required'),
    limit: readLimit,
    changedAfter,
  }),
  z.object({ read: z.literal('max-number'), limit: readLimit, changedAfter }),
  z.object({
    read: z.literal('by-number'),
    number: z.coerce.number().int().positive(),
    limit: readLimit,
    changedAfter,
  }),
  z.object({
    read: z.literal('open-for-cursors'),
    workflowCursorRecordIds: questionIdList,
    limit: readLimit,
    changedAfter,
  }),
  z.object({
    read: z.literal('open-for-tasks'),
    taskRecordIds: questionIdList,
    limit: readLimit,
    changedAfter,
  }),
  z.object({
    read: z.literal('unlinked-workflow'),
    project: z.string().min(1).optional(),
    workflowKey: z.string().min(1).optional(),
    limit: readLimit,
    changedAfter,
  }),
  z.object({
    read: z.literal('for-cursor'),
    workflowCursorRecordId: id,
    limit: readLimit,
    changedAfter,
  }),
  z.object({
    read: z.literal('rule-audit-reasons'),
    workflowCursorRecordId: id,
    actorSession: z.string().min(1),
    limit: readLimit,
    changedAfter,
  }),
])
export type QuestionReadInput = z.infer<typeof questionReadSchema>
export type MembershipQuestionReadInput =
  | (Extract<QuestionReadInput, { read: 'inbox' }> & {
      limit?: undefined
      changedAfter?: undefined
    })
  | Extract<QuestionReadInput, { read: 'open-for-tasks' }>

export function isMembershipQuestionRead(
  input: QuestionReadInput,
): input is MembershipQuestionReadInput {
  return (
    (input.read === 'inbox' && input.limit === undefined && input.changedAfter === undefined) ||
    input.read === 'open-for-tasks'
  )
}
type RulingReadInput = Extract<QuestionReadInput, { read: 'rulings' }>
export const QUESTION_RULINGS_PAGE_SIZE = 100
export type RulingPageCursor = {
  questionNumber: number
  changeHead?: RecordChangeCursor
}
export type RecordQuestionReadInput =
  | Exclude<QuestionReadInput, RulingReadInput>
  | (Omit<RulingReadInput, 'changedAfter'> & {
      changedAfter?: RecordChangeCursor | RulingPageCursor
    })
