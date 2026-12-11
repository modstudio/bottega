import { Database } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { applyMigrations, applyMigrationsBefore } from './migrations.ts'

const PROJECT = '01990000-0000-7000-8000-0000000000a1'
const OPERATOR = '01990000-0000-7000-8000-0000000000b1'
const CEILING = '01990000-0000-7000-8000-0000000000b2'
const SNAPSHOT = '01990000-0000-7000-8000-0000000000c1'

test('the refusal-override migration copies every landing override, keeps its id for the triage snapshot, and drops the old table', () => {
  const database = new Database(':memory:')
  database.exec('PRAGMA foreign_keys=ON')
  applyMigrationsBefore(database, '0246_refusal_override')
  database
    .query(
      `INSERT INTO project (record_id,name,path,canon,settings)
       VALUES (?,'fixture','/x',0,'{"trunk":"main"}')`,
    )
    .run(PROJECT)
  for (const [id, attribution, lenses] of [
    [OPERATOR, 'operator', '[]'],
    [CEILING, 'architect-ceiling', '["correctness"]'],
  ] as const) {
    database
      .query(
        `INSERT INTO landing_override
         (record_id,project,project_record_id,branch,tip,tree,patch_id,path_set,reason,attribution,missing_lenses,session_id,at)
         VALUES (?,'fixture',?,'DEV-1','tip','tree','patch','["a.ts"]','why',?,?,'session','2026-12-01T00:00:00Z')`,
      )
      .run(id, PROJECT, attribution, lenses)
  }
  database
    .query(
      `INSERT INTO landing_triage_snapshot
       (record_id,project,project_record_id,branch,tip,tree,review_record_ids,patch_id,tier,lens_rounds,finding_count,override_record_id,at)
       VALUES (?,'fixture',?,'DEV-1','tip','tree','[]','patch',1,1,0,?,'2026-12-01T00:00:00Z')`,
    )
    .run(SNAPSHOT, PROJECT, OPERATOR)

  applyMigrations(database)

  expect(
    database
      .query(
        'SELECT record_id,code,type,who,subject_kind,subject_id,disposition,attribution,missing_lenses FROM refusal_override ORDER BY record_id',
      )
      .all(),
  ).toEqual([
    {
      record_id: OPERATOR,
      code: 'pull-request.override-without-operator',
      type: 'user',
      who: 'session',
      subject_kind: 'branch',
      subject_id: 'fixture:DEV-1@tip',
      disposition: 'accepted',
      attribution: 'operator',
      missing_lenses: '[]',
    },
    {
      record_id: CEILING,
      code: 'pull-request.override-without-operator',
      type: 'bypass',
      who: 'session',
      subject_kind: 'branch',
      subject_id: 'fixture:DEV-1@tip',
      disposition: 'accepted',
      attribution: 'architect-ceiling',
      missing_lenses: '["correctness"]',
    },
  ])
  expect(
    database
      .query('SELECT override_record_id FROM landing_triage_snapshot WHERE record_id=?')
      .get(SNAPSHOT),
  ).toEqual({ override_record_id: OPERATOR })
  expect(
    database.query("SELECT COUNT(*) n FROM sqlite_master WHERE name='landing_override'").get(),
  ).toEqual({ n: 0 })
  expect(database.query('PRAGMA foreign_key_check').all()).toEqual([])
})

test('the spent-state migration adds a null spent_at to every existing override', () => {
  const database = new Database(':memory:')
  database.exec('PRAGMA foreign_keys=ON')
  applyMigrationsBefore(database, '0249_refusal_override_spent')
  database
    .query(
      `INSERT INTO refusal_override (record_id,code,type,subject_kind,subject_id,reason,disposition,at)
       VALUES (?,'hook.main-checkout-guard','bypass','checkout','/repo','why','accepted','2026-12-01T00:00:00Z')`,
    )
    .run(SNAPSHOT)
  applyMigrations(database)
  expect(
    database.query('SELECT spent_at FROM refusal_override WHERE record_id=?').get(SNAPSHOT),
  ).toEqual({ spent_at: null })
})
