// concern: local lifecycle schema reference
/** Describes existing parent keys for lifecycle migration generation. */
import { sqliteTable, text } from 'drizzle-orm/sqlite-core'

export const project = sqliteTable('project', {
  recordId: text('record_id').primaryKey().notNull(),
})

export const workflowVersion = sqliteTable('workflow_version', {
  recordId: text('record_id').primaryKey().notNull(),
})

export const stepCatalogueVersion = sqliteTable('step_catalogue_version', {
  recordId: text('record_id').primaryKey().notNull(),
})
