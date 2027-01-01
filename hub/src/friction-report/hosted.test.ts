import { expect, spyOn, test } from 'bun:test'
import { SQL } from 'bun'
import { Command } from 'commander'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { RECORD_ACTOR_ROLE } from '../../../shared/record/schema.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import {
  createHostedRecordFixture,
  HOSTED_FIXTURE_MACHINE_ID,
  pgliteSql,
} from '../../test/hosted-record-fixture.ts'
import * as localDb from '../db.ts'
import { registerReportCommands } from '../report-cli.ts'
import * as client from '../report-client.ts'
import { hostedFriction } from './hosted.ts'
import { renderFriction } from './render.ts'
import { collectFriction, type FrictionReport, frictionRequest } from './report.ts'

const spaces = [
  { spaceId: newRecordId(), slug: 'space-one' },
  { spaceId: newRecordId(), slug: 'space-two' },
]
const [a, b] = spaces.map((space) => space.spaceId) as [string, string]
const userId = newRecordId()
const projectA = newRecordId()
const projectB = newRecordId()
const otherProject = newRecordId()
const machineB = newRecordId()
const at = '2026-12-30T16:00:00Z'
const event = '2026-12-29T12:00:00Z'
const housekeepingEvent = '2026-12-29T13:00:00Z'
const input = frictionRequest.parse({ at, weeks: 1 })

async function seed(sql: SQL, machineA: string) {
  await sql`INSERT INTO space(id,name,slug,created_at)
    VALUES (${b}::uuid,'Two',${`friction-${b}`},now())`
  await sql`INSERT INTO membership(id,space_id,user_id,role,permission,created_at)
    VALUES (${newRecordId()}::uuid,${b}::uuid,${userId}::uuid,'member','write',now())`
  await sql`INSERT INTO project(id,space_id,name,created_at) VALUES
    (${projectA}::uuid,${a}::uuid,${PLATFORM_SLUG},now()),
    (${projectB}::uuid,${b}::uuid,${PLATFORM_SLUG},now()),
    (${otherProject}::uuid,${a}::uuid,'another-project',now())`
  await sql`INSERT INTO machine(id,user_id,name,registered_at,last_seen)
    VALUES (${machineB}::uuid,${userId}::uuid,'second-machine',now(),now())`
  await sql`INSERT INTO run
    (id,evidence_seq,space_id,project_id,machine_id,started_by_user_id,started_at,agent,job,
     prompt_sha,prompt_bytes,prompt_head,probe,status,turn,no_failover,automatic_failover,
     work_preserved,created_at,updated_at,provisioning_outcome)
    SELECT gen_random_uuid(), n, v.space, v.project, v.machine, ${userId}::uuid,
      ${event}::timestamptz,'test','implement','fixture',1,'fixture',n=2,'failed',1,false,false,
      false,now(),now(),v.outcome
    FROM (VALUES (${a}::uuid,${projectA}::uuid,${machineA}::uuid,'failed'),
                 (${b}::uuid,${projectB}::uuid,${machineB}::uuid,'ready'))
         v(space,project,machine,outcome) CROSS JOIN generate_series(1,2) n
    UNION ALL
    SELECT gen_random_uuid(), 3, ${a}::uuid, ${projectA}::uuid, ${machineA}::uuid,
      ${userId}::uuid, ${housekeepingEvent}::timestamptz,'(architect)','landing-tree',
      'fixture',1,'fixture',false,'failed',1,false,false,false,now(),now(),'ready'`
  await sql`INSERT INTO refusal_override
    (id,space_id,project_id,machine_id,code,type,session_id,subject_kind,subject_id,reason,disposition,at,created_at,updated_at)
    SELECT gen_random_uuid(),${a}::uuid,${projectA}::uuid,
      CASE WHEN n=310 THEN ${machineB}::uuid ELSE ${machineA}::uuid END,
      'task.document-type','bypass','bulk-session','doc',n::text,'fixture','false-positive',${event}::timestamptz,now(),now()
    FROM generate_series(1,310) n
    UNION ALL SELECT gen_random_uuid(),${b}::uuid,NULL,${machineB}::uuid,
      'task.document-type','bypass',NULL,'doc','other','fixture','disproportionate',${event}::timestamptz,now(),now()`
  await seedNotesAndStages(sql, machineA)
}

async function seedNotesAndStages(sql: SQL, machineA: string) {
  const idle = '2026-12-26T12:00:00Z'
  const workflow = newRecordId()
  const version = newRecordId()
  const catalogue = newRecordId()
  const catalogueVersion = newRecordId()
  const parent = newRecordId()
  const child = newRecordId()
  const switchFlow = newRecordId()
  const parentFlow = newRecordId()
  const recentFlow = newRecordId()
  const first = newRecordId()
  const unlinked = newRecordId()
  const parentStage = newRecordId()
  const recent = newRecordId()

  await sql`INSERT INTO hub_note
    (id,space_id,project_id,project_name,project,number,text,anchors,created_at,last_seen_at,updated_at,deleted_at)
    VALUES
      (${newRecordId()}::uuid,${a}::uuid,${projectA}::uuid,${PLATFORM_SLUG},${PLATFORM_SLUG},1,
       'platform note','[]',${idle}::timestamptz,now(),now(),NULL),
      (${newRecordId()}::uuid,${a}::uuid,${otherProject}::uuid,'another-project','another-project',1,
       'other note','[]',${idle}::timestamptz,now(),now(),NULL),
      (${newRecordId()}::uuid,${a}::uuid,${projectA}::uuid,${PLATFORM_SLUG},${PLATFORM_SLUG},2,
       'deleted note','[]',${idle}::timestamptz,now(),now(),now())`
  await sql`INSERT INTO hub_task
    (id,space_id,project_id,project_name,project,key,status_category,source,parent_id,first_seen,last_seen,created_at,updated_at)
    SELECT v.id,${a}::uuid,${projectA}::uuid,${PLATFORM_SLUG},${PLATFORM_SLUG},
      v.key,v.status,'local',v.parent_id,now(),now(),now(),now()
    FROM (VALUES (${parent}::uuid,'FIX-1','active',NULL::uuid),
                 (${child}::uuid,'FIX-2','open',${parent}::uuid)) v(id,key,status,parent_id)`
  await sql`INSERT INTO workflow (id,space_id,slug,created_at,updated_at)
    VALUES (${workflow}::uuid,${a}::uuid,'friction-fixture',now(),now())`
  await sql`INSERT INTO workflow_version
    (id,space_id,workflow_id,n,status,definition,author,reason,created_at,updated_at)
    VALUES (${version}::uuid,${a}::uuid,${workflow}::uuid,1,'production','{}','test','fixture',now(),now())`
  await sql`INSERT INTO step_catalogue (id,space_id,slug,created_at,updated_at)
    VALUES (${catalogue}::uuid,${a}::uuid,'friction-fixture',now(),now())`
  await sql`INSERT INTO step_catalogue_version
    (id,space_id,catalogue_id,n,status,definition,author,reason,created_at,updated_at)
    VALUES (${catalogueVersion}::uuid,${a}::uuid,${catalogue}::uuid,1,'production','{}','test','fixture',now(),now())`
  await sql`INSERT INTO task_flow
    (id,space_id,project_id,task_id,state,open_stage_record_id,opening_machine_id,updated_machine_id,revision,created_at,updated_at)
    SELECT v.id,${a}::uuid,${projectA}::uuid,v.task,'open',v.stage,v.machine,v.machine,1,v.at,v.at
    FROM (VALUES
      (${switchFlow}::uuid,NULL::uuid,${unlinked}::uuid,${machineA}::uuid,${idle}::timestamptz),
      (${parentFlow}::uuid,${parent}::uuid,${parentStage}::uuid,${machineB}::uuid,${idle}::timestamptz),
      (${recentFlow}::uuid,NULL::uuid,${recent}::uuid,${machineB}::uuid,${event}::timestamptz)
    ) v(id,task,stage,machine,at)`
  await sql`INSERT INTO task_flow_stage
    (id,space_id,project_id,flow_record_id,number,workflow,mode,workflow_version_id,catalogue_version_id,
     arguments,active_ordinal,active_slug,state,closed_step_notes,total_steps,opened_machine_id,
     last_advanced_machine_id,revision,created_at,updated_at,handed_off_from_record_id)
    SELECT v.id,${a}::uuid,${projectA}::uuid,v.flow,v.number,v.workflow,'default',
      ${version}::uuid,${catalogueVersion}::uuid,'{}',0,'start',v.state,'[]',1,v.machine,
      v.machine,1,v.at,v.at,v.handed_off
    FROM (VALUES
      (${first}::uuid,${switchFlow}::uuid,1,'ship-task','done',${machineA}::uuid,${idle}::timestamptz,NULL::uuid),
      (${newRecordId()}::uuid,${switchFlow}::uuid,2,'plan-task','done',${machineA}::uuid,${idle}::timestamptz,${first}::uuid),
      (${unlinked}::uuid,${switchFlow}::uuid,3,'fix-defect','running',${machineA}::uuid,${idle}::timestamptz,NULL::uuid),
      (${parentStage}::uuid,${parentFlow}::uuid,4,'plan-task','running',${machineB}::uuid,${idle}::timestamptz,NULL::uuid),
      (${recent}::uuid,${recentFlow}::uuid,5,'plan-task','running',${machineB}::uuid,${event}::timestamptz,NULL::uuid)
    ) v(id,flow,number,workflow,state,machine,at,handed_off)`
}

async function nativeFixture(adminUrl: string, actorUrl: string, flows: boolean) {
  const admin = new SQL(adminUrl)
  const sql = new SQL(actorUrl)
  const machineA = newRecordId()
  const close = async () => {
    await admin`DELETE FROM refusal_override WHERE space_id IN (${a}::uuid,${b}::uuid)`
    await admin`DELETE FROM run WHERE space_id IN (${a}::uuid,${b}::uuid)`
    await admin`DELETE FROM routing_evidence_head WHERE space_id IN (${a}::uuid,${b}::uuid)`
    await admin`DELETE FROM lifecycle_stage_attempt WHERE space_id = ${a}::uuid`
    await admin`DELETE FROM lifecycle_change WHERE space_id = ${a}::uuid`
    await admin`DELETE FROM task_flow_stage WHERE space_id = ${a}::uuid`
    await admin`DELETE FROM task_flow WHERE space_id = ${a}::uuid`
    await admin`DELETE FROM workflow_version WHERE space_id = ${a}::uuid`
    await admin`DELETE FROM workflow WHERE space_id = ${a}::uuid`
    await admin`DELETE FROM step_catalogue_version WHERE space_id = ${a}::uuid`
    await admin`DELETE FROM step_catalogue WHERE space_id = ${a}::uuid`
    await admin`DELETE FROM hub_task WHERE space_id = ${a}::uuid`
    await admin`DELETE FROM hub_note WHERE space_id = ${a}::uuid`
    await admin`DELETE FROM project WHERE id IN (${projectA}::uuid,${projectB}::uuid,${otherProject}::uuid)`
    await admin`DELETE FROM membership WHERE user_id=${userId}::uuid`
    await admin`DELETE FROM record_change WHERE space_id IN (${a}::uuid,${b}::uuid)`
    await admin`DELETE FROM space WHERE id IN (${a}::uuid,${b}::uuid)`
    await admin`DELETE FROM machine WHERE user_id=${userId}::uuid`
    await admin`DELETE FROM "user" WHERE id=${userId}::uuid`
    await Promise.all([admin.close(), sql.close()])
  }
  try {
    await admin`INSERT INTO "user"(id,email,name,created_at) VALUES
      (${userId}::uuid,${`${userId}@test.invalid`},'Fixture',now())`
    await admin`INSERT INTO space(id,name,slug,created_at) VALUES
      (${a}::uuid,'One',${`friction-${a}`},now())`
    await admin`INSERT INTO membership(id,space_id,user_id,role,permission,created_at)
      VALUES (${newRecordId()}::uuid,${a}::uuid,${userId}::uuid,'member','write',now())`
    await admin`INSERT INTO machine(id,user_id,name,registered_at,last_seen)
      VALUES (${machineA}::uuid,${userId}::uuid,'first-machine',now(),now())`
    await seed(admin, machineA)
    if (flows) await seedLifecycleFlows(admin, machineA)
    return { sql, close }
  } catch (error) {
    await close()
    throw error
  }
}

async function fixture(flows = false) {
  const adminUrl = process.env.BOTTEGA_TEST_POSTGRES_URL
  const actorUrl = process.env.BOTTEGA_RECORD_URL
  if (adminUrl && actorUrl) return nativeFixture(adminUrl, actorUrl, flows)
  const pg = await createHostedRecordFixture({ spaceId: a, userId })
  const sql = pgliteSql(pg)
  try {
    await pg.exec('RESET ROLE')
    await seed(sql, HOSTED_FIXTURE_MACHINE_ID)
    if (flows) await seedLifecycleFlows(sql, HOSTED_FIXTURE_MACHINE_ID)
    await pg.exec(`SET ROLE ${RECORD_ACTOR_ROLE}`)
    return { sql, close: () => pg.close() }
  } catch (error) {
    await pg.close()
    throw error
  }
}

async function expectPartialExit(report: FrictionReport) {
  const printed = spyOn(console, 'log').mockImplementation(() => {})
  const read = spyOn(client, 'hostedWeeklyFriction').mockResolvedValue(report)
  const local = spyOn(localDb, 'requireDatabase').mockImplementation(() => {
    throw new Error('Friction report opened SQLite')
  })
  const previous = process.exitCode ?? 0
  try {
    process.exitCode = 0
    const command = new Command().exitOverride()
    registerReportCommands(command)
    await command.parseAsync(['report', 'friction', '--json'], { from: 'user' })
    expect(process.exitCode).toBe(1)
    const json = JSON.parse(String(printed.mock.calls[0]?.[0])) as FrictionReport
    expect(json).toMatchObject({
      partial: true,
      machinesPartial: true,
      failures: [{ slug: 'space-two', error: 'statement timeout' }],
    })
    const rows = json.measures.flatMap((measure) => measure.rows)
    expect(rows.filter((row) => row.partial).map((row) => row.scope)).toContain('machine')
    for (const row of rows) expect(row.partial).toBe(row.scope !== 'project')
    expect(local).not.toHaveBeenCalled()
  } finally {
    process.exitCode = previous
    local.mockRestore()
    read.mockRestore()
    printed.mockRestore()
  }
}

test('hosted friction combines two machines and spaces, deduplicates the bulk pass, and exits nonzero on a partial read', async () => {
  const { sql, close } = await fixture()
  try {
    const read = ({ spaceId }: { spaceId: string }) =>
      hostedFriction(sql, { userId, spaceId }, input)
    // Serialize the embedded connection's transactions. Each read still binds its own tenant.
    const readings = new Map([
      [a, await read({ spaceId: a })],
      [b, await read({ spaceId: b })],
    ])
    const result = await collectFriction(
      input,
      spaces,
      async ({ spaceId }) => readings.get(spaceId)!,
    )
    const overrides = result.measures.find((group) => group.measure === 'override')!
    expect(overrides.rows[0]?.cells[1]).toEqual({
      raw: 311,
      incidents: 2,
      work: 2,
      unattributed: 1,
      rate: 1,
    })
    const namedProjects = overrides.rows.filter(
      (row) => row.scope === 'project' && row.label === PLATFORM_SLUG,
    )
    expect(namedProjects).toMatchObject([
      {
        space: { slug: 'space-one' },
        cells: [expect.anything(), { raw: 310, incidents: 1, work: 1 }],
      },
      {
        space: { slug: 'space-two' },
        cells: [expect.anything(), { raw: 0, incidents: 0, work: 1 }],
      },
    ])
    expect(
      overrides.rows.find((row) => row.scope === 'project' && row.label === null)?.cells[1],
    ).toMatchObject({
      raw: 1,
      incidents: 1,
      work: 0,
      rate: null,
    })
    expect(overrides.rows.find((row) => row.label === machineB)?.cells[1]).toMatchObject({
      raw: 2,
      incidents: 2,
      work: 1,
    })
    expect(
      result.measures.find((group) => group.measure === 'setup')?.rows[0]?.cells[1],
    ).toMatchObject({
      raw: 1,
      work: 2,
      rate: 0.5,
    })
    expect(
      result.measures.find((group) => group.measure === 'outside')?.rows[0]?.cells[1],
    ).toMatchObject({
      raw: 2,
      work: 2,
      rate: 1,
    })
    const notes = result.measures.find((group) => group.measure === 'notes')!
    expect(notes.rows.map((row) => row.scope)).toEqual(['total'])
    expect(notes.rows[0]?.cells[0]).toEqual({
      raw: 1,
      incidents: 1,
      work: 1,
      unattributed: 0,
      rate: 1,
    })
    const unlinked = result.measures.find((group) => group.measure === 'unlinked')!
    expect(unlinked.rows[0]?.cells[0]).toEqual({
      raw: 1,
      incidents: 1,
      work: 4,
      unattributed: 0,
      rate: 0.25,
    })
    expect(
      unlinked.rows.find((row) => row.scope === 'machine' && row.label !== machineB)?.cells[0],
    ).toEqual({ raw: 1, incidents: 1, work: 3, unattributed: 0, rate: 1 / 3 })
    expect(unlinked.rows.find((row) => row.label === machineB)?.cells[0]).toEqual({
      raw: 0,
      incidents: 0,
      work: 1,
      unattributed: 0,
      rate: 0,
    })
    const stuck = result.measures.find((group) => group.measure === 'stuck')!
    expect(stuck.rows[0]?.cells[1]).toEqual({
      raw: 1,
      incidents: 1,
      work: 3,
      unattributed: 1,
      rate: 1 / 3,
    })
    expect(
      stuck.rows.find((row) => row.scope === 'machine' && row.label !== machineB)?.cells[1],
    ).toEqual({ raw: 1, incidents: 1, work: 1, unattributed: 1, rate: 1 })
    expect(stuck.rows.find((row) => row.label === machineB)?.cells[1]).toEqual({
      raw: 0,
      incidents: 0,
      work: 2,
      unattributed: 0,
      rate: 0,
    })

    expect(result.machines.map((machine) => machine.latest_run)).toEqual([
      '2026-12-29T13:00:00.000Z',
      '2026-12-29T12:00:00.000Z',
    ])
    const partial = await collectFriction(input, spaces, async ({ spaceId }) => {
      if (spaceId === b) throw new Error('statement timeout')
      return readings.get(spaceId)!
    })
    expect(
      partial.measures.find((group) => group.measure === 'override')?.rows[0]?.cells[1],
    ).toMatchObject({
      raw: 310,
      incidents: 1,
      work: 1,
    })
    const displayed = renderFriction(partial)
    expect(displayed).toContain('Total (partial)')
    expect(displayed).toContain(`Machine ${result.machines[0]?.name} (partial)`)
    expect(displayed).toContain('Latest run by machine (partial)')
    expect(displayed).not.toContain(`Project space-one/${PLATFORM_SLUG} (partial)`)
    await expectPartialExit(partial)
  } finally {
    await close()
  }
}, 15_000)

async function seedLifecycleFlows(sql: SQL, machine: string) {
  const idle = '2026-12-26T12:00:00Z'
  await sql`
    INSERT INTO lifecycle_change
      (id,space_id,project_id,number,attempt,mode,current_stage,owner_machine,workflow_version_id,catalogue_version_id,created_at,updated_at)
    SELECT gen_random_uuid(),${a}::uuid,${projectA}::uuid,series.number,1,'default','explore',${machine},w.id,c.id,
      ${idle}::timestamptz,${idle}::timestamptz
    FROM workflow_version w CROSS JOIN step_catalogue_version c CROSS JOIN generate_series(1,4) AS series(number)
    WHERE w.space_id=${a}::uuid AND c.space_id=${a}::uuid`
  await sql`
    UPDATE lifecycle_change SET task_key='FIX-1',kind='feature',current_stage='open'
    WHERE space_id=${a}::uuid AND number=4`
  await sql`
    INSERT INTO lifecycle_change
      (id,space_id,project_id,task_key,kind,number,attempt,mode,current_stage,outcome,
       owner_machine,workflow_version_id,catalogue_version_id,created_at,updated_at)
    SELECT gen_random_uuid(),space_id,project_id,task_key,kind,6,series.attempt,'feature','open','done',
      owner_machine,workflow_version_id,catalogue_version_id,created_at + series.attempt * interval '1 second',updated_at
    FROM lifecycle_change CROSS JOIN generate_series(2,3) AS series(attempt)
    WHERE space_id=${a}::uuid AND number=4`
  await sql`
    INSERT INTO lifecycle_stage_attempt
      (id,space_id,project_id,change_id,stage,step,attempt,status,epoch,created_at,updated_at)
    SELECT gen_random_uuid(),space_id,project_id,id,
      CASE number WHEN 2 THEN 'land' ELSE 'explore' END,'start',1,
      CASE number WHEN 1 THEN 'running' ELSE 'done' END,1,created_at,updated_at
    FROM lifecycle_change WHERE space_id=${a}::uuid AND number IN (1,2,4,6)
    UNION ALL
    SELECT gen_random_uuid(),space_id,project_id,id,'land','land-retry',2,'done',1,
      created_at + interval '1 second',updated_at + interval '1 second'
    FROM lifecycle_change WHERE space_id=${a}::uuid AND number=2`
}

test('hosted friction counts a stuck flow and a finished flow once and omits an incomplete pin', async () => {
  const { sql, close } = await fixture(true)
  try {
    const { counts } = await hostedFriction(sql, { userId, spaceId: a }, input)
    const total = (measure: string) =>
      counts.find((row) => row.measure === measure && row.scope === 'total' && row.work > 0)
    expect(total('stuck')).toMatchObject({ raw: 2, work: 4, unattributed: 2 })
    expect(total('notes')).toMatchObject({ work: 2 })
    expect(total('unlinked')).toMatchObject({ raw: 2, work: 8 })
    expect(
      (await hostedFriction(sql, { userId, spaceId: b }, input)).counts.some(
        ({ measure }) => measure === 'stuck' || measure === 'notes',
      ),
    ).toBeFalse()
  } finally {
    await close()
  }
})
