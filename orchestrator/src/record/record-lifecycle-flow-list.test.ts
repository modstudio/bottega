import { expect, test } from 'bun:test'
import { newRecordId } from '../../../shared/record-id.ts'
import { createHostedRecordFixture, pgliteSql } from '../../test/fixtures/hosted-record.ts'
import { installRecordPool } from '../../test/fixtures/record-pool-injection.ts'
import { listHostedBoardClaims, takeHostedBoardClaim } from './record-board-claims.ts'
import { listLifecycleFlows } from './record-lifecycle.ts'

const spaceId = newRecordId()
const otherSpace = newRecordId()
const userId = newRecordId()
const projectId = newRecordId()
const otherProject = newRecordId()
const foreignProject = newRecordId()
const url = 'postgres://lifecycle-flow-list.test/record'
const tenant = { url, userId, spaceId, spaceIds: [spaceId, otherSpace] }
const session = 'hosted-flow-owner'
const key = 'DEV-3135'

function seedPinned(spaceId: string, projectId: string, taskKey: string) {
  const workflow = newRecordId()
  const workflowVersion = newRecordId()
  const catalogue = newRecordId()
  const catalogueVersion = newRecordId()
  const change = newRecordId()
  return `
    INSERT INTO workflow(id,space_id,slug,created_at,updated_at)
    VALUES ('${workflow}','${spaceId}','flow-${workflow}',now(),now());
    INSERT INTO workflow_version(id,space_id,workflow_id,n,status,definition,author,reason,created_at,updated_at)
    VALUES ('${workflowVersion}','${spaceId}','${workflow}',1,'production','{}','test','fixture',now(),now());
    INSERT INTO step_catalogue(id,space_id,slug,created_at,updated_at)
    VALUES ('${catalogue}','${spaceId}','flow-${catalogue}',now(),now());
    INSERT INTO step_catalogue_version(id,space_id,catalogue_id,n,status,definition,author,reason,created_at,updated_at)
    VALUES ('${catalogueVersion}','${spaceId}','${catalogue}',1,'production','{}','test','fixture',now(),now());
    INSERT INTO lifecycle_change
      (id,space_id,project_id,task_key,number,attempt,mode,current_stage,kind,owner_session,
       workflow_version_id,catalogue_version_id,created_at,updated_at)
    VALUES ('${change}','${spaceId}','${projectId}','${taskKey}',1,1,'default','open','fix','${session}',
      '${workflowVersion}','${catalogueVersion}',now(),now());
    INSERT INTO lifecycle_stage_attempt
      (id,space_id,project_id,change_id,stage,step,attempt,status,epoch,created_at,updated_at)
    VALUES ('${newRecordId()}','${spaceId}','${projectId}','${change}','open','start',1,'running',1,now(),now());
  `
}

async function hostedFixture() {
  const database = await createHostedRecordFixture({ spaceId, userId })
  await database.exec(`
    RESET ROLE;
    INSERT INTO space(id,name,slug,created_at) VALUES ('${otherSpace}','Other','flow-other',now());
    INSERT INTO membership(id,space_id,user_id,role,permission,created_at)
    VALUES ('${newRecordId()}','${otherSpace}','${userId}','member','write',now());
    INSERT INTO project(id,space_id,name,key_prefixes,created_at) VALUES
      ('${projectId}','${spaceId}','flow-project',ARRAY['DEV'],now()),
      ('${otherProject}','${spaceId}','flow-neighbor',ARRAY['DEV'],now()),
      ('${foreignProject}','${otherSpace}','flow-project',ARRAY['DEV'],now());
    ${seedPinned(spaceId, projectId, key)}
    ${seedPinned(spaceId, otherProject, 'DEV-NEIGHBOR')}
    ${seedPinned(otherSpace, foreignProject, key)}
    SET ROLE record_actor;
  `)
  const restore = installRecordPool(url, pgliteSql(database))
  return {
    database,
    async close() {
      restore()
      await database.close()
    },
  }
}

test('hosted lifecycle listing scopes a visible destination before applying project and task filters', async () => {
  const fixture = await hostedFixture()
  try {
    const options = { ...tenant, session, open: true, limit: 10 }
    expect(
      (await listLifecycleFlows(options)).map(({ change }) => change.projectId).sort(),
    ).toEqual([projectId, otherProject].sort())
    expect(await listLifecycleFlows({ ...options, projectId, taskKeys: [key] })).toMatchObject([
      { change: { projectId, taskKey: key }, attempts: [{ status: 'running' }] },
    ])
    expect(await listLifecycleFlows({ ...options, projectId: foreignProject })).toEqual([])
    expect(
      await listLifecycleFlows({ ...options, spaceId: otherSpace, projectId: foreignProject }),
    ).toMatchObject([{ change: { projectId: foreignProject } }])
  } finally {
    await fixture.close()
  }
})

test('hosted task claim admission and liveness follow the open flow and its owner', async () => {
  const fixture = await hostedFixture()
  try {
    const project = { ...tenant, project: 'flow-project', projectId }
    await expect(
      takeHostedBoardClaim({
        ...project,
        id: newRecordId(),
        subject: `task:${key}`,
        holderSession: 'other-session',
      }),
    ).rejects.toThrow('task claims follow task cursors')
    const claim = await takeHostedBoardClaim({
      ...project,
      id: newRecordId(),
      subject: `task:${key}`,
      holderSession: session,
    })
    await fixture.database.exec(`
      RESET ROLE;
      UPDATE board_claim SET lapses_at=now()-interval '1 second' WHERE id='${claim.id}';
      SET ROLE record_actor;
    `)
    expect((await listHostedBoardClaims(project)).claims).toMatchObject([
      { id: claim.id, live: true },
    ])
    await fixture.database.exec(`
      RESET ROLE;
      UPDATE lifecycle_stage_attempt SET status='done' WHERE project_id='${projectId}';
      SET ROLE record_actor;
    `)
    expect((await listHostedBoardClaims(project)).claims).toMatchObject([
      { id: claim.id, live: false },
    ])
  } finally {
    await fixture.close()
  }
})
