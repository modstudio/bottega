import { expect, test } from 'bun:test'
import { applyMigrations } from './migrations.ts'
import { migrationBoundaryTestDatabase } from './test-database.fixture.ts'

const migration = '0262_flow_workflow'

test('rebuilding workflow step tables preserves cursor rows and enforces either parent', () => {
  using database = migrationBoundaryTestDatabase(migration)
  database.exec(`
    INSERT INTO project(record_id,name,path,stack,settings) VALUES ('project','fixture','/fixture','bun','{}');
    INSERT INTO workflow(record_id,slug,created_at) VALUES ('workflow','fixture','now');
    INSERT INTO workflow_version(record_id,workflow_record_id,n,status,definition,author,reason,created_at)
      VALUES ('version','workflow',1,'production','{}','test','fixture','now');
    INSERT INTO step_catalogue(record_id,slug,created_at) VALUES ('catalogue','shared','now');
    INSERT INTO step_catalogue_version(record_id,catalogue_record_id,n,status,definition,author,reason,created_at)
      VALUES ('catalogue-version','catalogue',1,'production','{}','test','fixture','now');
    INSERT INTO workflow_cursor
      (record_id,number,project,project_record_id,workflow_slug,mode_slug,workflow_key,instance_id,
       workflow_version_record_id,catalogue_version_record_id,args,total_steps,created_at,updated_at)
      VALUES ('cursor',1,'fixture','project','fixture','default','DEV-1','','version','catalogue-version','{}',1,'now','now');
    INSERT INTO lifecycle_change(id,project_id,task_key,attempt,mode)
      VALUES ('flow','project','DEV-1',1,'default');
    INSERT INTO lifecycle_stage_attempt(id,project_id,change_id,stage,attempt,status,epoch)
      VALUES ('attempt','project','flow','open',1,'done',1);
    INSERT INTO workflow_obligation
      (rowid,record_id,cursor_record_id,step_ordinal,step_slug,floor,reason,created_at,
       require_pull_request,expected_exit_code,expected_status,floor_deferrable,session_id,
       satisfied_at,satisfied_step_ordinal,satisfied_step_slug,satisfied_evidence,
       abandoned_at,abandoned_reason,operator_ruling)
      VALUES (11,'obligation','cursor',1,'proof','artifact','reason','now',1,7,'failed',0,'session',
              'then',2,'finish','[]','later','closed',1);
    INSERT INTO workflow_step_text(rowid,record_id,cursor_record_id,step_ordinal,step_slug,body,created_at)
      VALUES (22,'text','cursor',1,'proof','evidence','now');
    INSERT INTO workflow_text_copy(rowid,record_id,workflow_text_record_id,cursor_record_id,task_document_reference,copied_at)
      VALUES (33,'copy','text','cursor','task:DEV-1/proof','now');
  `)
  const tables = ['workflow_obligation', 'workflow_step_text', 'workflow_text_copy']
  const rows = (table: string) =>
    database.query(`SELECT rowid,* FROM ${table} ORDER BY rowid`).all()
  const indexes = (table: string) =>
    database
      .query<{ name: string; unique: number }, []>(
        `SELECT name,"unique" FROM pragma_index_list('${table}') ORDER BY name`,
      )
      .all()
  const before = tables.map((table) => ({ rows: rows(table), indexes: indexes(table) }))
  expect(applyMigrations(database)).toContain(migration)
  for (const [index, table] of tables.entries()) {
    expect(rows(table)).toEqual(
      before[index]!.rows.map((row) => ({ ...(row as object), stage_attempt_id: null })),
    )
    expect(indexes(table)).toEqual(
      expect.arrayContaining([
        ...before[index]!.indexes,
        { name: `${table}_stage_attempt_id_idx`, unique: 0 },
      ]),
    )
    const update = database.query(`UPDATE ${table} SET cursor_record_id=?,stage_attempt_id=?`)
    expect(() => update.run(null, null)).toThrow(`${table}_one_step_check`)
    expect(() => update.run('cursor', 'attempt')).toThrow(`${table}_one_step_check`)
    update.run(null, 'attempt')
    expect(rows(table)).toEqual(
      before[index]!.rows.map((row) => ({
        ...(row as object),
        cursor_record_id: null,
        stage_attempt_id: 'attempt',
      })),
    )
  }
  database.exec("DELETE FROM lifecycle_stage_attempt WHERE id='attempt'")
  for (const table of tables) expect(rows(table)).toEqual([])
  expect(database.query('PRAGMA foreign_key_check').all()).toEqual([])
  expect(
    database
      .query(
        'SELECT workflow_version_id,catalogue_version_id,arguments,step_plan FROM lifecycle_change',
      )
      .get(),
  ).toEqual({
    workflow_version_id: null,
    catalogue_version_id: null,
    arguments: null,
    step_plan: null,
  })
  database.exec(`
    DELETE FROM workflow_cursor WHERE record_id='cursor';
    UPDATE lifecycle_change SET workflow_version_id='version',catalogue_version_id='catalogue-version'
    WHERE id='flow';
  `)
  for (const table of ['workflow_version', 'step_catalogue_version']) {
    expect(() => database.exec(`DELETE FROM ${table}`)).toThrow('FOREIGN KEY constraint failed')
  }
})
