// concern: local lifecycle schema reference
/** Describes the existing project key for lifecycle migration generation. */
import { sqliteTable, text } from 'drizzle-orm/sqlite-core'

export const project = sqliteTable('project', {
  recordId: text('record_id').primaryKey().notNull(),
})
