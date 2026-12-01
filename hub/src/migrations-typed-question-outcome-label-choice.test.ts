import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HUB_MIGRATION_BACKFILL_VALUES } from '../test/migration-values.ts'
import { applyMigrations, MIGRATIONS_FOLDER, migrationJournal } from './migrations.ts'

const evidenceMigration = '0043_typed_question_evidence'
const labelChoiceMigration = '0052_typed_question_outcome_label_choice'

test('label choice migration preserves a 0043 outcome with a null choice', () => {
  const folder = mkdtempSync(join(tmpdir(), 'hub-label-choice-migration-'))
  try {
    mkdirSync(join(folder, 'meta'))
    const journal = migrationJournal()
    const evidenceIndex = journal.findIndex((entry) => entry.tag === evidenceMigration)
    const entries = journal.slice(0, evidenceIndex + 1)
    for (const entry of entries)
      copyFileSync(join(MIGRATIONS_FOLDER, `${entry.tag}.sql`), join(folder, `${entry.tag}.sql`))
    writeFileSync(
      join(folder, 'meta', '_journal.json'),
      JSON.stringify({ version: '7', dialect: 'sqlite', entries }),
    )
    const database = new Database(':memory:')
    database.exec('PRAGMA foreign_keys = ON')
    applyMigrations(database, folder, HUB_MIGRATION_BACKFILL_VALUES)
    database.run(
      `INSERT INTO typed_question_outcome
       (record_id,question_id,question_version,subject_ref,label,source,created_at)
       VALUES ('outcome-id','note_duplicate',1,'subject-id',1,'same-as','2026-01-01')`,
    )

    expect(applyMigrations(database, undefined, HUB_MIGRATION_BACKFILL_VALUES)).toContain(
      labelChoiceMigration,
    )
    expect(
      database
        .query(`SELECT label_choice FROM typed_question_outcome WHERE record_id='outcome-id'`)
        .get(),
    ).toEqual({ label_choice: null })
    database.close()
  } finally {
    rmSync(folder, { recursive: true, force: true })
  }
})
