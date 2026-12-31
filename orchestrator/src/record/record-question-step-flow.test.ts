import { expect, test } from 'bun:test'
import { newRecordId } from '../../../shared/record-id.ts'
import { createHostedRecordFixture, pgliteSql } from '../../test/fixtures/hosted-record.ts'
import { readRecordQuestionRows } from './record-question-read.ts'
import { questionValuesForWrite } from './record-question-step.ts'

async function seedFlow(
  database: Awaited<ReturnType<typeof createHostedRecordFixture>>,
  space: string,
) {
  const project = newRecordId()
  const workflow = newRecordId()
  const version = newRecordId()
  const catalogue = newRecordId()
  const catalogueVersion = newRecordId()
  const flow = newRecordId()
  const step = newRecordId()
  const latest = newRecordId()
  await database.exec(`
    RESET ROLE;
    INSERT INTO project (id,space_id,name,key_prefixes,created_at)
      VALUES ('${project}','${space}','flow-question-fixture',ARRAY['DEV'],now());
    INSERT INTO workflow (id,space_id,slug,created_at,updated_at)
      VALUES ('${workflow}','${space}','pinned',now(),now());
    INSERT INTO workflow_version
      (id,space_id,workflow_id,n,status,definition,author,reason,created_at,updated_at)
      VALUES ('${version}','${space}','${workflow}',1,'production','{}','test','fixture',now(),now());
    INSERT INTO step_catalogue (id,space_id,slug,created_at,updated_at)
      VALUES ('${catalogue}','${space}','pinned',now(),now());
    INSERT INTO step_catalogue_version
      (id,space_id,catalogue_id,n,status,definition,author,reason,created_at,updated_at)
      VALUES ('${catalogueVersion}','${space}','${catalogue}',1,'production','{}','test','fixture',now(),now());
    INSERT INTO lifecycle_change
      (id,space_id,project_id,number,attempt,mode,current_stage,owner_session,
       workflow_version_id,catalogue_version_id,arguments,created_at,updated_at)
      VALUES ('${flow}','${space}','${project}',17,1,'default','explore','owner',
        '${version}','${catalogueVersion}','{}',now(),now());
    INSERT INTO lifecycle_stage_attempt
      (id,space_id,project_id,change_id,attempt,stage,step,status,epoch,created_at,updated_at)
      VALUES ('${step}','${space}','${project}','${flow}',1,'explore','signoff','waiting',0,now(),now()),
        ('${latest}','${space}','${project}','${flow}',2,'explore','later','done',0,
         now()+interval '1 second',now()+interval '1 second');
    SET ROLE record_actor;
  `)
  return { flow, project }
}

test('hosted workflow question binding uses the open attempt and preserves the recorded step', async () => {
  const space = newRecordId()
  const user = newRecordId()
  const database = await createHostedRecordFixture({ spaceId: space, userId: user })
  try {
    const { flow, project } = await seedFlow(database, space)
    const sql = pgliteSql(database)
    const now = new Date().toISOString()
    const payload = {
      workflowCursorRecordId: flow,
      askedAt: now,
      createdAt: now,
      updatedAt: now,
      flowStep: { ordinal: 7, slug: 'signoff' },
    }
    const values = await questionValuesForWrite(sql, payload, project, null, flow, true)
    expect(values).toMatchObject({ workflowStepOrdinal: 7, workflowStepSlug: 'signoff' })
    await expect(
      questionValuesForWrite(
        sql,
        {
          ...payload,
          flowStep: { ordinal: 8, slug: 'later' },
        },
        project,
        null,
        flow,
        true,
      ),
    ).rejects.toThrow('open step')

    const machine = newRecordId()
    const question = newRecordId()
    await database.exec(`
      RESET ROLE;
      INSERT INTO machine (id,user_id,name,registered_at,last_seen)
        VALUES ('${machine}','${user}','flow-question-fixture',now(),now());
      INSERT INTO question
        (id,space_id,machine_id,workflow_cursor_record_id,project_id,number,revision,
         workflow_step_ordinal,workflow_step_slug,withheld_fields,asked_at,question,created_at,updated_at)
        VALUES ('${question}','${space}','${machine}','${flow}','${project}',1,1,7,
          'signoff','{}',now(),'Proceed?',now(),now());
      SET ROLE record_actor;
    `)
    const reading = { read: 'by-id' as const, ids: [question] }
    expect((await readRecordQuestionRows(sql, reading)).items).toMatchObject([
      {
        workflow_cursor_number: 17,
        cursor_state: 'awaiting-ruling',
      },
    ])
    await database.exec(`
      RESET ROLE;
      UPDATE lifecycle_stage_attempt SET status='done' WHERE change_id='${flow}';
      SET ROLE record_actor;
    `)
    expect((await readRecordQuestionRows(sql, reading)).items).toMatchObject([
      {
        workflow_cursor_number: 17,
        cursor_state: 'done',
      },
    ])
  } finally {
    await database.close()
  }
})
