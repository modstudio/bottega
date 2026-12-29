import { expect, test } from 'bun:test'
import { installOverrideRequest, passRefusal } from '../refusal-override/refusal-override-pass.ts'
import { db, writeTransaction } from './db.ts'
import {
  dropOverrideSubject,
  MIGRATION_LIVE_ROWS,
  migrationDropTransactionCheck,
} from './migration-drop-check.ts'
import type { MigrationDropResult } from './migration-drop-decision.ts'
import { withMigrationDropPreflight } from './migration-drop-update.ts'

const migration = '0260_override_test'
const remedy = { kind: 'edit' as const, text: 'Drain fixture' }

function requestPass() {
  installOverrideRequest(
    { code: MIGRATION_LIVE_ROWS, type: 'user', reason: 'fixture ruling', rulingId: null },
    { actors: 'ask', rulesReadable: true },
  )
}

test.each(['spent', 'cleared', 'uncovered', 'failed'] as const)(
  'update retires the pass after a %s child',
  async (outcome) => {
    const database = db()
    const table = `drop_override_${outcome}`
    database.exec(`CREATE TABLE ${table}(id INTEGER); INSERT INTO ${table} VALUES (1)`)
    const drop: MigrationDropResult = {
      migration,
      target: table,
      state: 'blocked',
      count: 1,
      remedy,
    }
    const subject = dropOverrideSubject([drop])
    const snapshot = () => ({
      schema: database.query('SELECT * FROM sqlite_master ORDER BY name').all(),
      rows: database.query(`SELECT * FROM ${table}`).all(),
      version: database.query('PRAGMA user_version').get(),
    })
    const before = snapshot()
    let pulled = false
    requestPass()
    try {
      const run = withMigrationDropPreflight([drop], { log: () => {} }, async () => {
        installOverrideRequest(null)
        if (outcome === 'failed') throw new Error('migration child failed')
        if (outcome === 'cleared') database.exec(`DELETE FROM ${table}`)
        const entries = [
          {
            idx: 260,
            when: 1,
            tag: migration,
            drops: [{ target: table, live: `SELECT count(*) FROM ${table}`, clearedBy: remedy }],
          },
          ...(outcome === 'uncovered'
            ? [
                {
                  idx: 261,
                  when: 2,
                  tag: '0261_uncovered',
                  drops: [
                    {
                      target: `${table}.id`,
                      live: "SELECT count(*) FROM sqlite_master WHERE name='new_live_dependency'",
                      clearedBy: remedy,
                    },
                  ],
                },
              ]
            : []),
        ]
        writeTransaction(() => {
          const check = migrationDropTransactionCheck(database, entries, (store, scope) =>
            passRefusal(MIGRATION_LIVE_ROWS, scope, store),
          )
          check(entries[0]!, 0)
          database.exec(`DROP TABLE ${table}`)
          if (outcome === 'uncovered') {
            database.exec('CREATE TABLE new_live_dependency(id INTEGER)')
            check(entries[1]!, 1)
          }
        }, database)
        pulled = true
      })
      if (outcome === 'failed' || outcome === 'uncovered') {
        await expect(run).rejects.toThrow(
          outcome === 'failed' ? 'migration child failed' : '0261_uncovered',
        )
        expect(snapshot()).toEqual(before)
        expect(pulled).toBeFalse()
      } else {
        await run
        expect(pulled).toBeTrue()
        expect(database.query('SELECT name FROM sqlite_master WHERE name=?').get(table)).toBeNull()
      }
      expect(
        database
          .query(
            'SELECT spent_at FROM refusal_override WHERE code=? AND subject_kind=? AND subject_id=?',
          )
          .all(MIGRATION_LIVE_ROWS, subject.kind, subject.id),
      ).toEqual([{ spent_at: expect.any(String) }])
    } finally {
      installOverrideRequest(null)
      database.exec(`DROP TABLE IF EXISTS ${table}`)
    }
  },
)

test('a failed pass cleanup is reported beside the migration failure, not in its place', async () => {
  const database = db()
  const drop: MigrationDropResult = {
    migration,
    target: 'drop_override_cleanup',
    state: 'blocked',
    count: 1,
    remedy,
  }
  requestPass()
  try {
    const failure = await withMigrationDropPreflight([drop], { log: () => {} }, async () => {
      database.exec('ALTER TABLE refusal_override RENAME TO refusal_override_hidden')
      throw new Error('migration child failed')
    }).then(
      () => '',
      (error: Error) => error.message,
    )
    expect(failure).toContain('migration child failed')
    expect(failure).toContain('refusal_override')
  } finally {
    installOverrideRequest(null)
    database.exec('ALTER TABLE refusal_override_hidden RENAME TO refusal_override')
  }
})
