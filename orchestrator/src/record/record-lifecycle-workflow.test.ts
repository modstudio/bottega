import { expect, test } from 'bun:test'
import { newRecordId } from '../../../shared/record-id.ts'
import { createHostedRecordFixture } from '../../test/fixtures/hosted-record.ts'

test('hosted workflow rows accept exactly one parent and the flow holds its versions', async () => {
  const [
    space,
    user,
    project,
    machine,
    workflow,
    version,
    catalogue,
    catalogueVersion,
    flow,
    stage,
    change,
    attempt,
  ] = Array.from({ length: 12 }, () => newRecordId())
  const database = await createHostedRecordFixture({ spaceId: space!, userId: user! })
  try {
    await database.exec(`
      RESET ROLE;
      INSERT INTO project(id,space_id,name,created_at) VALUES ('${project}','${space}','fixture',now());
      INSERT INTO machine(id,user_id,name,registered_at,last_seen) VALUES ('${machine}','${user}','fixture',now(),now());
      INSERT INTO workflow(id,space_id,slug,created_at,updated_at) VALUES ('${workflow}','${space}','fixture',now(),now());
      INSERT INTO workflow_version(id,space_id,workflow_id,n,status,definition,author,reason,created_at,updated_at)
        VALUES ('${version}','${space}','${workflow}',1,'production','{}','test','fixture',now(),now());
      INSERT INTO step_catalogue(id,space_id,slug,created_at,updated_at)
        VALUES ('${catalogue}','${space}','shared',now(),now());
      INSERT INTO step_catalogue_version(id,space_id,catalogue_id,n,status,definition,author,reason,created_at,updated_at)
        VALUES ('${catalogueVersion}','${space}','${catalogue}',1,'production','{}','test','fixture',now(),now());
      INSERT INTO task_flow(id,space_id,project_id,state,opening_machine_id,updated_machine_id,revision,created_at,updated_at)
        VALUES ('${flow}','${space}','${project}','open','${machine}','${machine}',1,now(),now());
      INSERT INTO task_flow_stage(id,space_id,flow_record_id,project_id,number,workflow,mode,workflow_version_id,
        catalogue_version_id,arguments,active_ordinal,active_slug,state,closed_step_notes,total_steps,
        opened_machine_id,last_advanced_machine_id,revision,created_at,updated_at)
        VALUES ('${stage}','${space}','${flow}','${project}',1,'fixture','default','${version}','${catalogueVersion}',
          '{}',0,'proof','running','[]',1,'${machine}','${machine}',1,now(),now());
      INSERT INTO lifecycle_change(id,space_id,project_id,task_key,attempt,mode,workflow_version_id,catalogue_version_id)
        VALUES ('${change}','${space}','${project}','DEV-1',1,'default','${version}','${catalogueVersion}');
      INSERT INTO lifecycle_stage_attempt(id,space_id,project_id,change_id,stage,attempt,status,epoch)
        VALUES ('${attempt}','${space}','${project}','${change}','open',1,'done',1);
    `)
    const stepRows = [
      [
        'workflow_obligation',
        'step_ordinal,step_slug,floor,reason,created_at',
        "1,'proof','article','reason',now()",
      ],
      ['workflow_step_text', 'step_ordinal,step_slug,body,created_at', "1,'proof','body',now()"],
      [
        'workflow_text_copy',
        'workflow_text_record_id,task_document_reference,copied_at',
        "gen_random_uuid(),'task:DEV-1/proof',now()",
      ],
    ]
    for (const [table, columns, values] of stepRows) {
      const insert = `INSERT INTO ${table}(id,space_id,stage_record_id,stage_attempt_id,${columns})
        VALUES (gen_random_uuid(),$1,$2,$3,${values})`
      await expect(database.query(insert, [space, null, null])).rejects.toThrow(
        `${table}_one_step_check`,
      )
      await expect(database.query(insert, [space, stage, attempt])).rejects.toThrow(
        `${table}_one_step_check`,
      )
      await database.query(insert, [space, stage, null])
      await database.query(insert, [space, null, attempt])
    }
    await database.query('DELETE FROM lifecycle_stage_attempt WHERE id=$1', [attempt])
    for (const [table] of stepRows) {
      expect(
        (await database.query(`SELECT stage_record_id,stage_attempt_id FROM ${table}`)).rows,
      ).toEqual([{ stage_record_id: stage, stage_attempt_id: null }])
    }
    await database.query('DELETE FROM task_flow_stage WHERE id=$1', [stage])
    await expect(
      database.query('DELETE FROM workflow_version WHERE id=$1', [version]),
    ).rejects.toThrow(/lifecycle_change/)
    await expect(
      database.query('DELETE FROM step_catalogue_version WHERE id=$1', [catalogueVersion]),
    ).rejects.toThrow(/lifecycle_change/)
  } finally {
    await database.close()
  }
})
