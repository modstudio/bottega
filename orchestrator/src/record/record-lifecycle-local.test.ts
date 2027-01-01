import type { Database } from 'bun:sqlite'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { newRecordId } from '../../../shared/record-id.ts'
import { fixtureProjectRecordId, migratedTestDatabase } from '../database/test-database.fixture.ts'
import { purgeLocalOrchestratorProject } from '../project/project-purge-local.ts'
import { projectReferenceCounts } from '../project/project-reference-counts.ts'
import { relinkProjectIdentity } from '../project/project-relink.ts'
import { STANDARD_OPEN_HOOKS } from '../runtime/store-hooks.ts'
import { lifecycleClientContract } from './lifecycle-client-contract.fixture.ts'
import { selectLifecycleClient } from './lifecycle-client-selection.ts'
import { localLifecycleClient } from './record-lifecycle-local.ts'

describe('SQLite lifecycle client', () => {
  let database: Database
  let project: string
  beforeEach(() => {
    database = migratedTestDatabase()
    project = fixtureProjectRecordId(database)
  })
  afterEach(() => database.close())

  lifecycleClientContract(
    () => localLifecycleClient(database),
    () => project,
    (id) => {
      database
        .query(`UPDATE lifecycle_change SET lease_until='2000-01-01T00:00:00.000Z' WHERE id=?`)
        .run(id)
    },
    (id, updatedAt) => {
      database
        .query('UPDATE lifecycle_stage_attempt SET updated_at=? WHERE id=?')
        .run(updatedAt, id)
    },
    () => {
      const [workflow, catalogue, workflowVersionId, catalogueVersionId] = Array.from(
        { length: 4 },
        newRecordId,
      )
      database.exec(`
        INSERT INTO workflow(record_id,slug,created_at) VALUES ('${workflow}','move-${workflow}','now');
        INSERT INTO workflow_version(record_id,workflow_record_id,n,status,definition,author,reason,created_at)
          VALUES ('${workflowVersionId}','${workflow}',1,'production','{}','test','fixture','now');
        INSERT INTO step_catalogue(record_id,slug,created_at) VALUES ('${catalogue}','move-${catalogue}','now');
        INSERT INTO step_catalogue_version(record_id,catalogue_record_id,n,status,definition,author,reason,created_at)
          VALUES ('${catalogueVersionId}','${catalogue}',1,'production','{}','test','fixture','now');
      `)
      return {
        workflowVersionId: workflowVersionId!,
        catalogueVersionId: catalogueVersionId!,
        arguments: {},
        stepPlan: [],
      }
    },
    (table, verb) => {
      database.exec(`CREATE TEMP TRIGGER fail_move BEFORE ${verb} ON ${table}
        BEGIN SELECT RAISE(ABORT, 'forced lifecycle move failure'); END;`)
      return () => database.exec('DROP TRIGGER fail_move')
    },
    () => database,
    undefined,
    undefined,
    (input, number, pin, withQuestion) => {
      database.run(
        `INSERT INTO workflow_cursor
         (record_id,number,project,project_record_id,workflow_slug,mode_slug,workflow_key,instance_id,
          session_id,workflow_version_record_id,catalogue_version_record_id,args,ordinal,step_slug,state,
          closed,total_steps,created_at,updated_at,revision)
         VALUES (?,?,'fixture',?,'plan-task','feature',?,'','conversion-owner',?,?,'{}',0,'start',
          'running','[]',1,'now','now',1)`,
        [
          input.cursorId,
          number,
          input.projectId,
          input.taskKey,
          pin.workflowVersionId,
          pin.catalogueVersionId,
        ],
      )
      if (withQuestion)
        database.run(
          `INSERT INTO question(number,record_id,workflow_cursor_record_id,asked_at,question)
         VALUES (1,?,?,'2026-12-20','Continue this plan?')`,
          [newRecordId(), input.cursorId],
        )
    },
  )

  test('project relink and purge cover the change and all three children', async () => {
    const client = localLifecycleClient(database)
    const target = { destinationSpaceId: '' }
    const owner = { session: 'purge-owner', machine: 'purge-machine' }
    const flow = await client.openLifecycleFlow({ projectId: project, ...owner }, target)
    const fence = { ...owner, epoch: flow.epoch }
    await client.writeLifecycleAttempt(
      flow.id,
      { ...fence, stage: 'explore', attempt: 1, status: 'done' },
      target,
    )
    const resource = await client.writeLifecycleResourceIntent(
      flow.id,
      {
        ...fence,
        kind: 'tree',
        desired: 'present',
        observed: 'present',
      },
      target,
    )
    await client.takeLifecycleClaim(
      resource.id,
      { ...owner, holderKind: 'attempt', holderId: 'purge-holder' },
      target,
    )
    const counts = {
      lifecycle_change: 1,
      lifecycle_stage_attempt: 1,
      lifecycle_resource: 1,
      lifecycle_claim: 1,
    }
    expect(await projectReferenceCounts(database, project)).toMatchObject(counts)
    const newId = newRecordId()
    const name = 'run-fixture'
    expect(
      relinkProjectIdentity({ name, recordId: project }, newId, database).rewritten,
    ).toMatchObject(counts)
    expect(await projectReferenceCounts(database, newId)).toMatchObject(counts)

    const removed = purgeLocalOrchestratorProject(database, newId, name)
    for (const [table, count] of Object.entries(counts))
      expect(removed).toContainEqual({ table, count })
  })

  test('writes store caller timestamps with milliseconds', async () => {
    const client = localLifecycleClient(database)
    const target = { destinationSpaceId: '' }
    const owner = { session: 'timestamp-owner', machine: 'timestamp-machine' }
    const flow = await client.openLifecycleFlow({ projectId: project, ...owner }, target)
    const fence = { session: owner.session, epoch: flow.epoch }
    const attempt = await client.writeLifecycleAttempt(
      flow.id,
      {
        ...fence,
        stage: 'explore',
        attempt: 1,
        status: 'done',
        startedAt: '2026-12-30T12:00:00Z',
        endedAt: '2026-12-30T12:00:00.5Z',
      },
      target,
    )
    const resource = await client.writeLifecycleResourceIntent(
      flow.id,
      { ...fence, machine: owner.machine, kind: 'tree', desired: 'present', observed: 'present' },
      target,
    )
    const claim = await client.takeLifecycleClaim(
      resource.id,
      {
        holderKind: 'attempt',
        holderId: attempt.id,
        machine: owner.machine,
        liveUntil: '2026-12-30T12:00:01Z',
      },
      target,
    )

    expect(
      database
        .query('SELECT started_at,ended_at FROM lifecycle_stage_attempt WHERE id=?')
        .get(attempt.id),
    ).toEqual({ started_at: '2026-12-30T12:00:00.000Z', ended_at: '2026-12-30T12:00:00.500Z' })
    expect(
      database.query('SELECT live_until FROM lifecycle_claim WHERE id=?').get(claim.id),
    ).toEqual({ live_until: '2026-12-30T12:00:01.000Z' })
  })

  test('a claim is cleared by its own machine after its resource names another', async () => {
    const client = localLifecycleClient(database)
    const target = { destinationSpaceId: '' }
    const owner = { session: 'claim-owner', machine: 'claim-machine' }
    const flow = await client.openLifecycleFlow({ projectId: project, ...owner }, target)
    const resource = await client.writeLifecycleResourceIntent(
      flow.id,
      { ...owner, epoch: flow.epoch, kind: 'tree', desired: 'present', observed: 'present' },
      target,
    )
    const claim = await client.takeLifecycleClaim(
      resource.id,
      { machine: owner.machine, holderKind: 'attempt', holderId: 'claim-holder' },
      target,
    )
    database
      .query('UPDATE lifecycle_resource SET machine=? WHERE id=?')
      .run('other-machine', resource.id)

    await expect(
      client.clearLifecycleClaim(claim.id, { machine: 'other-machine' }, target),
    ).rejects.toMatchObject({ code: 'lifecycle_claim_wrong_machine' })
    expect(
      (await client.clearLifecycleClaim(claim.id, { machine: owner.machine }, target)).clearedAt,
    ).not.toBeNull()
  })

  test('a store with refused record authority selects no lifecycle client', () => {
    const prior = process.env.BOTTEGA_RECORD_API_URL
    delete process.env.BOTTEGA_RECORD_API_URL
    try {
      database
        .query('INSERT INTO record_install_binding(id,bound_at,record_origin) VALUES (1,?,NULL)')
        .run('2026-11-05')
      expect(() => selectLifecycleClient(database)).toThrow(
        'this install is bound to a hosted record with no recorded address',
      )
    } finally {
      if (prior === undefined) delete process.env.BOTTEGA_RECORD_API_URL
      else process.env.BOTTEGA_RECORD_API_URL = prior
    }
  })

  test('configured record authority refuses local reads and writes of every lifecycle table', () => {
    const prior = process.env.BOTTEGA_RECORD_API_URL
    process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
    try {
      const guarded = STANDARD_OPEN_HOOKS.access!(database)
      for (const table of [
        'lifecycle_change',
        'lifecycle_stage_attempt',
        'lifecycle_resource',
        'lifecycle_claim',
      ]) {
        expect(() => guarded.query(`SELECT * FROM ${table}`).all()).toThrow(table)
        expect(() => guarded.run(`DELETE FROM ${table}`)).toThrow(table)
      }
    } finally {
      if (prior === undefined) delete process.env.BOTTEGA_RECORD_API_URL
      else process.env.BOTTEGA_RECORD_API_URL = prior
    }
  })
})
