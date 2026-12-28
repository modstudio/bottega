import { expect, test } from 'bun:test'
import { applyMigrations } from './migrations.ts'
import { migrationBoundaryTestDatabase } from './test-database.fixture.ts'

const MIGRATION = '0257_codex_default_model'

test.each([
  { probedAt: null, model: 'gpt-6.2-sol' },
  { probedAt: '2026-12-01T00:00:00.000Z', model: 'gpt-5.6-sol' },
])('a codex row probed at $probedAt ends on $model', ({ probedAt, model }) => {
  const database = migrationBoundaryTestDatabase(MIGRATION)
  try {
    database
      .query("UPDATE agent SET model='gpt-5.6-sol',probed_at=? WHERE name='codex'")
      .run(probedAt)

    expect(applyMigrations(database)).toContain(MIGRATION)

    expect(database.query("SELECT model FROM agent WHERE name='codex'").get()).toEqual({ model })
  } finally {
    database.close()
  }
})
