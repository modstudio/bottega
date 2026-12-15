// concern: postgres-schema-lifecycle
/** Hosted lifecycle changes, attempts, resources, and claims. */

import { sql } from 'drizzle-orm'
import {
  type AnyPgColumn,
  bigint,
  check,
  index,
  integer,
  jsonb,
  pgPolicy,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core'
import { LIFECYCLE_STAGE_STATUSES, LIFECYCLE_STAGES } from '../lifecycle-stages.ts'
import {
  project,
  RECORD_ACTOR_ROLE,
  RECORD_OWNER_ROLE,
  RECORD_READER_ROLE,
  spaceIdentity,
  writeMembershipPredicate,
} from './schema.ts'

const identity = () => uuid('id').primaryKey()
const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
const updatedAt = () => timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
const stageCheck = (column: AnyPgColumn) =>
  sql`${column} IN ${sql.raw(`(${LIFECYCLE_STAGES.map((value) => `'${value}'`).join(',')})`)}`
const statusCheck = (column: AnyPgColumn) =>
  sql`${column} IN ${sql.raw(`(${LIFECYCLE_STAGE_STATUSES.map((value) => `'${value}'`).join(',')})`)}`
const jsonValueCheck = (column: AnyPgColumn) => sql`jsonb_typeof(${column}) <> 'string'`

function lifecyclePolicies(table: string, spaceId: AnyPgColumn) {
  const ownsSpace = sql`${spaceId} = nullif(current_setting('app.space_id', true), '')::uuid`
  const writesRow = sql`(${ownsSpace}) AND (${writeMembershipPredicate(spaceId)})`
  const readerSpaces = sql`${spaceId} = ANY(
    string_to_array(nullif(current_setting('app.space_ids', true), ''), ',')::uuid[]
  )`
  return [
    pgPolicy(`${table}_actor_select`, {
      for: 'select',
      to: RECORD_ACTOR_ROLE,
      using: ownsSpace,
    }),
    pgPolicy(`${table}_actor_insert`, {
      for: 'insert',
      to: RECORD_ACTOR_ROLE,
      withCheck: writesRow,
    }),
    pgPolicy(`${table}_actor_update`, {
      for: 'update',
      to: RECORD_ACTOR_ROLE,
      using: writesRow,
      withCheck: writesRow,
    }),
    pgPolicy(`${table}_reader_select`, {
      for: 'select',
      to: RECORD_READER_ROLE,
      using: readerSpaces,
    }),
    pgPolicy(`${table}_owner_select`, {
      for: 'select',
      to: RECORD_OWNER_ROLE,
      using: sql`true`,
    }),
  ]
}

export const lifecycleChange = pgTable.withRLS(
  'lifecycle_change',
  {
    id: identity(),
    spaceId: spaceIdentity(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => project.id),
    taskKey: text('task_key').notNull(),
    attempt: integer().notNull(),
    mode: text().notNull(),
    currentStage: text('current_stage'),
    outcome: text(),
    ownerSession: text('owner_session'),
    ownerMachine: text('owner_machine'),
    leaseUntil: timestamp('lease_until', { withTimezone: true }),
    epoch: bigint({ mode: 'number' }).notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    unique('lifecycle_change_task_attempt_unique').on(
      table.spaceId,
      table.projectId,
      table.taskKey,
      table.attempt,
    ),
    index('lifecycle_change_task_idx').on(table.spaceId, table.projectId, table.taskKey),
    check('lifecycle_change_attempt_check', sql`${table.attempt} >= 1`),
    check(
      'lifecycle_change_current_stage_check',
      sql`${table.currentStage} IS NULL OR ${stageCheck(table.currentStage)}`,
    ),
    check(
      'lifecycle_change_outcome_check',
      sql`${table.outcome} IS NULL OR ${table.outcome} IN ('done','abandoned','landed-stage-failed')`,
    ),
    ...lifecyclePolicies('lifecycle_change', table.spaceId),
  ],
)

export const lifecycleStageAttempt = pgTable.withRLS(
  'lifecycle_stage_attempt',
  {
    id: identity(),
    spaceId: spaceIdentity(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => project.id),
    changeId: uuid('change_id')
      .notNull()
      .references(() => lifecycleChange.id),
    stage: text().notNull(),
    attempt: integer().notNull(),
    status: text().notNull(),
    epoch: bigint({ mode: 'number' }).notNull(),
    outputs: jsonb().notNull().default([]),
    error: text(),
    remedy: text(),
    idempotencyKey: text('idempotency_key'),
    waitName: text('wait_name'),
    waitPayload: jsonb('wait_payload'),
    startedAt: timestamp('started_at', { withTimezone: true }),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    unique('lifecycle_stage_attempt_unique').on(table.changeId, table.stage, table.attempt),
    uniqueIndex('lifecycle_stage_attempt_idempotency_unique')
      .on(table.changeId, table.idempotencyKey)
      .where(sql`${table.idempotencyKey} IS NOT NULL`),
    index('lifecycle_stage_attempt_change_id_idx').on(table.changeId, table.id),
    check('lifecycle_stage_attempt_number_check', sql`${table.attempt} >= 1`),
    check('lifecycle_stage_attempt_stage_check', stageCheck(table.stage)),
    check('lifecycle_stage_attempt_status_check', statusCheck(table.status)),
    check('lifecycle_stage_attempt_outputs_json_check', jsonValueCheck(table.outputs)),
    check(
      'lifecycle_stage_attempt_wait_payload_json_check',
      sql`${table.waitPayload} IS NULL OR ${jsonValueCheck(table.waitPayload)}`,
    ),
    ...lifecyclePolicies('lifecycle_stage_attempt', table.spaceId),
  ],
)

export const lifecycleResource = pgTable.withRLS(
  'lifecycle_resource',
  {
    id: identity(),
    spaceId: spaceIdentity(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => project.id),
    changeId: uuid('change_id')
      .notNull()
      .references(() => lifecycleChange.id),
    parentId: uuid('parent_id').references((): AnyPgColumn => lifecycleResource.id),
    machine: text().notNull(),
    kind: text().notNull(),
    path: text(),
    branch: text(),
    desired: text().notNull(),
    observed: text().notNull(),
    observedAt: timestamp('observed_at', { withTimezone: true }),
    epoch: bigint({ mode: 'number' }).notNull(),
    undo: jsonb(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    index('lifecycle_resource_change_idx').on(table.changeId),
    check(
      'lifecycle_resource_kind_check',
      sql`${table.kind} IN ('tree','database','ports','compose','service')`,
    ),
    check('lifecycle_resource_desired_check', sql`${table.desired} IN ('present','released')`),
    check(
      'lifecycle_resource_observed_check',
      sql`${table.observed} IN ('present','absent','unknown')`,
    ),
    check(
      'lifecycle_resource_undo_json_check',
      sql`${table.undo} IS NULL OR ${jsonValueCheck(table.undo)}`,
    ),
    ...lifecyclePolicies('lifecycle_resource', table.spaceId),
  ],
)

export const lifecycleClaim = pgTable.withRLS(
  'lifecycle_claim',
  {
    id: identity(),
    spaceId: spaceIdentity(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => project.id),
    resourceId: uuid('resource_id')
      .notNull()
      .references(() => lifecycleResource.id),
    holderKind: text('holder_kind').notNull(),
    holderId: text('holder_id').notNull(),
    machine: text().notNull(),
    liveUntil: timestamp('live_until', { withTimezone: true }),
    createdAt: createdAt(),
    clearedAt: timestamp('cleared_at', { withTimezone: true }),
  },
  (table) => [
    index('lifecycle_claim_live_resource_idx')
      .on(table.resourceId)
      .where(sql`${table.clearedAt} IS NULL`),
    check(
      'lifecycle_claim_holder_kind_check',
      sql`${table.holderKind} IN ('attempt','session','process')`,
    ),
    ...lifecyclePolicies('lifecycle_claim', table.spaceId),
  ],
)
