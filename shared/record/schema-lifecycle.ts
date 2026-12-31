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
import {
  LIFECYCLE_CHANGE_OUTCOMES,
  LIFECYCLE_CLAIM_HOLDER_KINDS,
  LIFECYCLE_FLOW_KINDS,
  LIFECYCLE_RESOURCE_DESIRES,
  LIFECYCLE_RESOURCE_KINDS,
  LIFECYCLE_RESOURCE_OBSERVATIONS,
} from '../lifecycle-contract.ts'
import { LIFECYCLE_STAGE_STATUSES, LIFECYCLE_STAGES } from '../lifecycle-stages.ts'
import {
  project,
  RECORD_ACTOR_ROLE,
  RECORD_OWNER_ROLE,
  RECORD_READER_ROLE,
  spaceIdentity,
  writeMembershipPredicate,
} from './schema.ts'
import { stepCatalogueVersion, workflowVersion } from './schema-workflow-catalogue.ts'

const identity = () => uuid('id').primaryKey()
const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
const updatedAt = () => timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
const stageCheck = (column: AnyPgColumn) =>
  sql`${column} IN ${sql.raw(`(${LIFECYCLE_STAGES.map((value) => `'${value}'`).join(',')})`)}`
const statusCheck = (column: AnyPgColumn) =>
  sql`${column} IN ${sql.raw(`(${LIFECYCLE_STAGE_STATUSES.map((value) => `'${value}'`).join(',')})`)}`
const valuesCheck = (column: AnyPgColumn, values: readonly string[]) =>
  sql`${column} IN ${sql.raw(`(${values.map((value) => `'${value}'`).join(',')})`)}`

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
    pgPolicy(`${table}_actor_delete`, {
      for: 'delete',
      to: RECORD_ACTOR_ROLE,
      using: writesRow,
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
    taskKey: text('task_key'),
    workflowVersionId: uuid('workflow_version_id').references(() => workflowVersion.id),
    catalogueVersionId: uuid('catalogue_version_id').references(() => stepCatalogueVersion.id),
    arguments: jsonb(),
    stepPlan: jsonb('step_plan'),
    number: integer(),
    kind: text(),
    currentAt: timestamp('current_at', { withTimezone: true }),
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
    uniqueIndex('lifecycle_change_number_attempt_unique')
      .on(table.projectId, table.number, table.attempt)
      .where(sql`${table.number} IS NOT NULL`),
    uniqueIndex('lifecycle_change_open_number_unique')
      .on(table.projectId, table.number)
      .where(sql`${table.number} IS NOT NULL AND ${table.outcome} IS NULL`),
    uniqueIndex('lifecycle_change_open_task_unique')
      .on(table.projectId, table.taskKey)
      .where(sql`${table.number} IS NOT NULL AND ${table.outcome} IS NULL`),
    check(
      'lifecycle_change_kind_check',
      sql`CASE WHEN ${table.number} IS NOT NULL AND ${table.taskKey} IS NOT NULL
        THEN ${table.kind} IS NOT NULL AND ${valuesCheck(table.kind, LIFECYCLE_FLOW_KINDS)}
        ELSE ${table.kind} IS NULL END`,
    ),
    check(
      'lifecycle_change_unkeyed_explore_check',
      sql`${table.taskKey} IS NOT NULL OR
        (${table.number} IS NOT NULL AND ${table.kind} IS NULL AND
          ${table.currentStage} IS NOT DISTINCT FROM 'explore')`,
    ),
    index('lifecycle_change_task_idx').on(table.spaceId, table.projectId, table.taskKey),
    check('lifecycle_change_attempt_check', sql`${table.attempt} >= 1`),
    check(
      'lifecycle_change_current_stage_check',
      sql`${table.currentStage} IS NULL OR ${stageCheck(table.currentStage)}`,
    ),
    check(
      'lifecycle_change_outcome_check',
      sql`${table.outcome} IS NULL OR ${valuesCheck(table.outcome, LIFECYCLE_CHANGE_OUTCOMES)}`,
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
    step: text(),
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
      .references(() => lifecycleChange.id, { onDelete: 'cascade' }),
    parentId: uuid('parent_id').references((): AnyPgColumn => lifecycleResource.id),
    name: text(),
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
    uniqueIndex('lifecycle_resource_tree_change_unique')
      .on(table.changeId)
      .where(sql`${table.kind} = 'tree'`),
    uniqueIndex('lifecycle_resource_child_name_unique')
      .on(table.parentId, table.kind, table.name)
      .where(sql`${table.parentId} IS NOT NULL`),
    check(
      'lifecycle_resource_child_name_check',
      sql`${table.parentId} IS NULL OR ${table.name} IS NOT NULL`,
    ),
    check('lifecycle_resource_kind_check', valuesCheck(table.kind, LIFECYCLE_RESOURCE_KINDS)),
    check(
      'lifecycle_resource_desired_check',
      valuesCheck(table.desired, LIFECYCLE_RESOURCE_DESIRES),
    ),
    check(
      'lifecycle_resource_observed_check',
      valuesCheck(table.observed, LIFECYCLE_RESOURCE_OBSERVATIONS),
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
    uniqueIndex('lifecycle_claim_live_holder_unique')
      .on(table.resourceId, table.holderKind, table.holderId)
      .where(sql`${table.clearedAt} IS NULL`),
    check(
      'lifecycle_claim_holder_kind_check',
      valuesCheck(table.holderKind, LIFECYCLE_CLAIM_HOLDER_KINDS),
    ),
    ...lifecyclePolicies('lifecycle_claim', table.spaceId),
  ],
)
