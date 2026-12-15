// concern: postgres-schema-question
/** Knows the hosted question evidence shape. Must not know local execution or synchronization. */
import { type SQLWrapper, sql } from 'drizzle-orm'
import {
  bigint,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core'
import { machine, project, space, spaceIdentity, tenantPolicies } from './schema.ts'
import { hubTask } from './schema-hub.ts'
import { run } from './schema-run.ts'

export function hostedQuestionWins(incoming: SQLWrapper, hosted: SQLWrapper) {
  return sql`${incoming} > ${hosted}`
}

export const question = pgTable.withRLS(
  'question',
  {
    id: uuid().primaryKey(),
    number: integer(),
    spaceId: spaceIdentity(),
    runId: uuid('run_id').references(() => run.id),
    workflowKey: text('workflow_key'),
    workflowTaskId: uuid('workflow_task_id').references(() => hubTask.id, {
      onDelete: 'set null',
    }),
    workflowCursorRecordId: uuid('workflow_cursor_record_id'),
    workflowStepOrdinal: integer('workflow_step_ordinal'),
    workflowStepSlug: text('workflow_step_slug'),
    projectId: uuid('project_id').references(() => project.id),
    machineId: uuid('machine_id')
      .notNull()
      .references(() => machine.id),
    revision: integer().notNull(),
    lastRequestId: uuid('last_request_id'),
    askedAt: timestamp('asked_at', { withTimezone: true }).notNull(),
    question: text().notNull(),
    options: jsonb(),
    recommendation: text(),
    why: text(),
    askedVia: text('asked_via'),
    kind: text(),
    typedOptions: jsonb('typed_options'),
    criteria: jsonb(),
    levels: jsonb(),
    answer: text(),
    answerValue: text('answer_value'),
    answeredByKind: text('answered_by_kind'),
    answerBasis: text('answer_basis'),
    answeredAt: timestamp('answered_at', { withTimezone: true }),
    answeredBy: text('answered_by'),
    answeredByName: text('answered_by_name'),
    answererKind: text('answerer_kind'),
    answerChannel: text('answer_channel'),
    answerOverrideCode: text('answer_override_code'),
    jevPick: text('jev_pick'),
    jevConfidence: doublePrecision('jev_confidence'),
    jevProbabilities: jsonb('jev_probabilities'),
    jevModel: text('jev_model'),
    jevInputTokens: integer('jev_input_tokens'),
    jevError: text('jev_error'),
    jevAgreed: integer('jev_agreed'),
    jevQuestionVersion: integer('jev_question_version'),
    jevFits: doublePrecision('jev_fits'),
    jevOrderFlipped: integer('jev_order_flipped'),
    awaitingOperatorAt: timestamp('awaiting_operator_at', { withTimezone: true }),
    relayedBy: text('relayed_by'),
    overturnedAt: timestamp('overturned_at', { withTimezone: true }),
    overturnedBy: text('overturned_by'),
    overturnedByName: text('overturned_by_name'),
    overturnReason: text('overturn_reason'),
    replacement: text(),
    filedAs: text('filed_as'),
    filedRef: text('filed_ref'),
    filedRecordId: uuid('filed_record_id'),
    filedLabel: text('filed_label'),
    filedAt: timestamp('filed_at', { withTimezone: true }),
    closedAt: timestamp('closed_at', { withTimezone: true }),
    closeReason: text('close_reason'),
    withheldFields: jsonb('withheld_fields').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
  },
  (table) => [
    uniqueIndex('question_space_number_unique').on(table.spaceId, table.number),
    index('question_run_id_idx').on(table.runId),
    index('question_workflow_cursor_record_id_idx').on(table.workflowCursorRecordId),
    index('question_workflow_task_id_idx').on(table.workflowTaskId),
    index('question_unlinked_workflow_key_idx')
      .on(table.spaceId, table.workflowKey)
      .where(sql`${table.workflowTaskId} IS NULL AND ${table.workflowKey} IS NOT NULL`),
    ...tenantPolicies('question', table.spaceId),
  ],
)

export const questionNumberCounter = pgTable.withRLS(
  'question_number_counter',
  {
    id: uuid().primaryKey().default(sql`public.record_uuid_v7()`),
    spaceId: uuid('space_id')
      .notNull()
      .references(() => space.id, { onDelete: 'cascade' }),
    next: bigint({ mode: 'bigint' }).notNull(),
  },
  (table) => [
    unique('question_number_counter_space_unique').on(table.spaceId),
    ...tenantPolicies('question_number_counter', table.spaceId),
  ],
)

export const questionMutationAudit = pgTable.withRLS(
  'question_mutation_audit',
  {
    id: uuid('id').primaryKey(),
    questionId: uuid('question_id')
      .notNull()
      .references(() => question.id),
    spaceId: spaceIdentity(),
    action: text().notNull(),
    actorSession: text('actor_session'),
    at: timestamp({ withTimezone: true }).notNull(),
    reason: text(),
  },
  (table) => [
    unique('question_mutation_audit_identity').on(table.questionId, table.action, table.at),
    ...tenantPolicies('question_mutation_audit', table.spaceId),
  ],
)
