// concern: local lifecycle schema
/** Defines the SQLite lifecycle tables for a local-only install. */
import { sql } from 'drizzle-orm'
import {
  type AnySQLiteColumn,
  check,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core'
import {
  LIFECYCLE_CHANGE_OUTCOMES,
  LIFECYCLE_CLAIM_HOLDER_KINDS,
  LIFECYCLE_FLOW_KINDS,
  LIFECYCLE_RESOURCE_DESIRES,
  LIFECYCLE_RESOURCE_KINDS,
  LIFECYCLE_RESOURCE_OBSERVATIONS,
} from '../../../shared/lifecycle-contract.ts'
import { LIFECYCLE_STAGE_STATUSES, LIFECYCLE_STAGES } from '../../../shared/lifecycle-stages.ts'
import { project, stepCatalogueVersion, workflowVersion } from './lifecycle-project-schema.ts'

const identity = () => text('id').notNull()
const createdAt = () =>
  text('created_at').notNull().default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`)
const updatedAt = () =>
  text('updated_at').notNull().default(sql`(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`)
const stageCheck = (column: AnySQLiteColumn) =>
  sql`${column} IN ${sql.raw(`(${LIFECYCLE_STAGES.map((value) => `'${value}'`).join(',')})`)}`
const statusCheck = (column: AnySQLiteColumn) =>
  sql`${column} IN ${sql.raw(`(${LIFECYCLE_STAGE_STATUSES.map((value) => `'${value}'`).join(',')})`)}`
const valuesCheck = (column: AnySQLiteColumn, values: readonly string[]) =>
  sql`${column} IN ${sql.raw(`(${values.map((value) => `'${value}'`).join(',')})`)}`

export const lifecycleChange = sqliteTable(
  'lifecycle_change',
  {
    id: identity(),
    projectId: text('project_id')
      .notNull()
      .references(() => project.recordId),
    taskKey: text('task_key'),
    workflowVersionId: text('workflow_version_id').references(() => workflowVersion.recordId),
    catalogueVersionId: text('catalogue_version_id').references(
      () => stepCatalogueVersion.recordId,
    ),
    arguments: text('arguments', { mode: 'json' }),
    stepPlan: text('step_plan', { mode: 'json' }),
    number: integer(),
    kind: text(),
    currentAt: text('current_at'),
    attempt: integer().notNull(),
    mode: text().notNull(),
    currentStage: text('current_stage'),
    outcome: text(),
    ownerSession: text('owner_session'),
    ownerMachine: text('owner_machine'),
    leaseUntil: text('lease_until'),
    epoch: integer('epoch').notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    primaryKey({ columns: [table.id] }),
    uniqueIndex('lifecycle_change_task_attempt_unique').on(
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
          ${table.currentStage} IS 'explore')`,
    ),
    index('lifecycle_change_task_idx').on(table.projectId, table.taskKey),
    index('lifecycle_change_workflow_version_idx').on(table.workflowVersionId),
    index('lifecycle_change_catalogue_version_idx').on(table.catalogueVersionId),
    check('lifecycle_change_attempt_check', sql`${table.attempt} >= 1`),
    check(
      'lifecycle_change_current_stage_check',
      sql`${table.currentStage} IS NULL OR ${stageCheck(table.currentStage)}`,
    ),
    check(
      'lifecycle_change_outcome_check',
      sql`${table.outcome} IS NULL OR ${valuesCheck(table.outcome, LIFECYCLE_CHANGE_OUTCOMES)}`,
    ),
  ],
)

export const lifecycleStageAttempt = sqliteTable(
  'lifecycle_stage_attempt',
  {
    id: identity(),
    projectId: text('project_id')
      .notNull()
      .references(() => project.recordId),
    changeId: text('change_id')
      .notNull()
      .references(() => lifecycleChange.id),
    stage: text().notNull(),
    step: text(),
    attempt: integer().notNull(),
    status: text().notNull(),
    epoch: integer('epoch').notNull(),
    outputs: text('outputs', { mode: 'json' }).notNull().default([]),
    error: text(),
    remedy: text(),
    idempotencyKey: text('idempotency_key'),
    waitName: text('wait_name'),
    waitPayload: text('wait_payload', { mode: 'json' }),
    startedAt: text('started_at'),
    endedAt: text('ended_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    primaryKey({ columns: [table.id] }),
    uniqueIndex('lifecycle_stage_attempt_unique').on(table.changeId, table.stage, table.attempt),
    uniqueIndex('lifecycle_stage_attempt_idempotency_unique')
      .on(table.changeId, table.idempotencyKey)
      .where(sql`${table.idempotencyKey} IS NOT NULL`),
    index('lifecycle_stage_attempt_project_idx').on(table.projectId),
    index('lifecycle_stage_attempt_change_id_idx').on(table.changeId, table.id),
    check('lifecycle_stage_attempt_number_check', sql`${table.attempt} >= 1`),
    check('lifecycle_stage_attempt_stage_check', stageCheck(table.stage)),
    check('lifecycle_stage_attempt_status_check', statusCheck(table.status)),
  ],
)

export const lifecycleResource = sqliteTable(
  'lifecycle_resource',
  {
    id: identity(),
    projectId: text('project_id')
      .notNull()
      .references(() => project.recordId),
    changeId: text('change_id')
      .notNull()
      .references(() => lifecycleChange.id, { onDelete: 'cascade' }),
    parentId: text('parent_id').references((): AnySQLiteColumn => lifecycleResource.id),
    name: text(),
    machine: text().notNull(),
    kind: text().notNull(),
    path: text(),
    branch: text(),
    desired: text().notNull(),
    observed: text().notNull(),
    observedAt: text('observed_at'),
    epoch: integer('epoch').notNull(),
    undo: text('undo', { mode: 'json' }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    primaryKey({ columns: [table.id] }),
    index('lifecycle_resource_project_idx').on(table.projectId),
    index('lifecycle_resource_parent_idx').on(table.parentId),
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
  ],
)

export const lifecycleClaim = sqliteTable(
  'lifecycle_claim',
  {
    id: identity(),
    projectId: text('project_id')
      .notNull()
      .references(() => project.recordId),
    resourceId: text('resource_id')
      .notNull()
      .references(() => lifecycleResource.id),
    holderKind: text('holder_kind').notNull(),
    holderId: text('holder_id').notNull(),
    machine: text().notNull(),
    liveUntil: text('live_until'),
    createdAt: createdAt(),
    clearedAt: text('cleared_at'),
  },
  (table) => [
    primaryKey({ columns: [table.id] }),
    index('lifecycle_claim_project_idx').on(table.projectId),
    index('lifecycle_claim_resource_idx').on(table.resourceId),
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
  ],
)
