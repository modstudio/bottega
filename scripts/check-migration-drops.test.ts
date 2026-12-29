import { expect, test } from 'bun:test'
import { migrationDropDeclarationErrors } from './check-migration-drops.ts'

const entry = { idx: 260, when: 1, tag: '0260_test' }
const declare = (target: string) => ({
  ...entry,
  drops: [{ target, live: 'SELECT 0', clearedBy: { kind: 'edit' as const, text: 'Clear rows' } }],
})

test('the gate detects planted undeclared table and column drops', () => {
  expect(
    migrationDropDeclarationErrors(
      entry,
      `
    -- DROP TABLE fake;
    ALTER TABLE "work" DROP COLUMN [payload];
    DROP TABLE IF EXISTS archive;
  `,
    ),
  ).toEqual([
    expect.stringContaining('drops work.payload without a declaration'),
    expect.stringContaining('drops archive without a declaration'),
  ])
})

test('the gate rejects stale declarations and exempts a same-entry temporary table', () => {
  const sql =
    "CREATE TABLE tmp (value TEXT); INSERT INTO tmp VALUES ('DROP TABLE work;'); DROP TABLE tmp;"
  expect(migrationDropDeclarationErrors(declare('archive'), sql)).toEqual([
    expect.stringContaining('declares a drop of archive'),
  ])
  expect(migrationDropDeclarationErrors(entry, sql)).toEqual([])
})

test('the gate accepts declared rebuilds and applied legacy entries', () => {
  const sql =
    'CREATE TABLE copy (id INTEGER); INSERT INTO copy SELECT id FROM work; DROP TABLE work; CREATE TABLE work (id INTEGER); INSERT INTO work SELECT id FROM copy; DROP TABLE copy;'
  expect(
    migrationDropDeclarationErrors(
      {
        ...entry,
        drops: [{ target: 'work', rebuilt: true }],
      },
      sql,
    ),
  ).toEqual([])
  expect(migrationDropDeclarationErrors({ ...entry, idx: 259 }, sql)).toEqual([])
})

const rebuiltEntry = (target: string) => ({ ...entry, drops: [{ target, rebuilt: true as const }] })

test.each([
  'DROP TABLE work;',
  'DROP TABLE work; CREATE TABLE work (id INTEGER);',
  'CREATE TABLE next (id INTEGER); INSERT INTO next SELECT id FROM other; DROP TABLE work; ALTER TABLE next RENAME TO work;',
  'CREATE TABLE copy AS SELECT * FROM work; DROP TABLE work;',
  'CREATE TABLE next AS SELECT * FROM work WHERE id = 1; DROP TABLE work; ALTER TABLE next RENAME TO work;',
  'CREATE TABLE next AS SELECT (SELECT max(id) FROM work) AS id FROM other; DROP TABLE work; ALTER TABLE next RENAME TO work;',
  'CREATE TEMP TABLE copy AS SELECT * FROM work; DROP TABLE work; CREATE TABLE work (id INTEGER); DROP TABLE copy;',
])('the gate rejects a rebuild that loses the table or its rows %#', (sql) => {
  expect(migrationDropDeclarationErrors(rebuiltEntry('work'), sql)).toEqual([
    expect.stringContaining('its SQL does not create it again with its rows'),
  ])
})

test('the gate accepts the rename and snapshot forms of a rebuild', () => {
  expect(
    migrationDropDeclarationErrors(
      rebuiltEntry('work'),
      'CREATE TEMP TABLE copy AS SELECT * FROM work; DROP TABLE work; CREATE TABLE work (id INTEGER); INSERT INTO work SELECT * FROM copy; DROP TABLE copy;',
    ),
  ).toEqual([])
  expect(
    migrationDropDeclarationErrors(
      rebuiltEntry('work'),
      'CREATE TABLE next (id INTEGER); INSERT INTO next (id) SELECT w.id FROM main.work AS w; DROP TABLE work; ALTER TABLE next RENAME TO work;',
    ),
  ).toEqual([])
  expect(
    migrationDropDeclarationErrors(
      rebuiltEntry('work_old'),
      'ALTER TABLE work RENAME TO work_old; CREATE TABLE work (id INTEGER); INSERT INTO work SELECT id FROM work_old; DROP TABLE work_old;',
    ),
  ).toEqual([])
})

test('the gate rejects a declared drop inside a backfill block', () => {
  expect(
    migrationDropDeclarationErrors(entry, '-- BACKFILL\nDROP TABLE work;\n-- /BACKFILL\n'),
  ).toEqual([expect.stringContaining('drops work in a backfill block')])
})

test('a temporary table does not exempt the stored table of the same name', () => {
  const create = 'CREATE TEMP TABLE jobs (id INTEGER);'
  expect(migrationDropDeclarationErrors(entry, `${create} DROP TABLE main.jobs;`)).toEqual([
    expect.stringContaining('drops jobs without a declaration'),
  ])
  expect(migrationDropDeclarationErrors(entry, `${create} DROP TABLE jobs;`)).toEqual([])
  const renamedAway = `${create} ALTER TABLE jobs RENAME TO staged; DROP TABLE jobs;`
  expect(migrationDropDeclarationErrors(entry, renamedAway)).toEqual([
    expect.stringContaining('drops jobs without a declaration'),
  ])
  const renamed =
    'CREATE TEMP TABLE scratch (id INTEGER); ALTER TABLE temp.scratch RENAME TO jobs; DROP TABLE main.jobs;'
  expect(migrationDropDeclarationErrors(entry, renamed)).toEqual([
    expect.stringContaining('drops jobs without a declaration'),
  ])
})
