import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { Hono } from 'hono'
import { RECORD_ACTOR_ROLE } from '../../../shared/record/schema.ts'
import { bindTenant } from '../../../shared/record/tenant.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import type * as PostgresRls from '../../test/fixtures/postgres-rls.ts'
import { pageRecordItems } from '../record/record-cursor.ts'
import {
  assignLifecycleFlow,
  clearLifecycleClaim,
  closeLifecycleChange,
  getLifecycleChange,
  listLifecycleChanges,
  listLifecycleClaims,
  listLifecycleResources,
  listLifecycleStageFailures,
  openLifecycleChange,
  openLifecycleFlow,
  releaseLifecycleLease,
  renewLifecycleLease,
  takeLifecycleClaim,
  takeLifecycleLease,
  writeLifecycleAttempt,
  writeLifecycleResourceIntent,
  writeLifecycleResourceObservation,
} from '../record/record-lifecycle.ts'
import { lifecycleClientContract } from './lifecycle-client-contract.fixture.ts'
import { machineId } from './machine-identity.ts'
import { recordApiError } from './record-api-client-error.ts'
import { recordLifecycleClient } from './record-api-client-lifecycle.ts'
import type { RecordClientRequest } from './record-api-client-paths.ts'
import { renderRecordApiRefusal } from './record-api-errors.ts'
import { registerRecordLifecycleRoutes } from './record-api-lifecycle-routes.ts'
import * as lifecycle from './record-lifecycle.ts'
import * as moves from './record-lifecycle-move.ts'
import {
  expectLifecycleLockWait,
  postgresFlowQuestions,
  postgresFlowText,
  questionFixtureSeedSql,
} from './record-lifecycle-postgres.fixture.ts'
import { recordPool } from './record-pool.ts'

const actorUrl = process.env.BOTTEGA_TEST_LIFECYCLE_URL
const realPostgres = actorUrl ? describe : describe.skip

const SPACE_A = '01990000-0000-7000-8000-000000029061'
const SPACE_B = '01990000-0000-7000-8000-000000029062'
const USER_WRITE = '01990000-0000-7000-8000-000000029063'
const USER_READ = '01990000-0000-7000-8000-000000029064'
const PROJECT_A = '01990000-0000-7000-8000-000000029065'
const PROJECT_B = '01990000-0000-7000-8000-000000029066'
const MACHINE = 'lifecycle-proof-machine'

const tenant = {
  url: actorUrl!,
  userId: USER_WRITE,
  spaceId: SPACE_A,
  spaceIds: [SPACE_A],
}

async function openTestChange(input: Parameters<typeof openLifecycleChange>[0]) {
  const result = await openLifecycleChange(input)
  if (result.kind !== 'ok') throw new Error(`unexpected open flow ${result.number}`)
  return result.change
}

realPostgres('hosted lifecycle fencing and RLS', () => {
  // The fixture reaches the orchestrator preload, which the root suite must not
  // load; only the real-Postgres harness, run from orchestrator/, imports it.
  let asSpace: typeof PostgresRls.asSpace
  let psql: typeof PostgresRls.psql
  let succeeds: typeof PostgresRls.succeeds
  beforeAll(async () => {
    ;({ asSpace, psql, succeeds } = await import('../../test/fixtures/postgres-rls.ts'))
    succeeds(
      'postgres',
      'postgres',
      `
      INSERT INTO space (id,name,slug,created_at) VALUES
        ('${SPACE_A}','lifecycle-a','lifecycle-a',now()),
        ('${SPACE_B}','lifecycle-b','lifecycle-b',now());
      INSERT INTO "user" (id,email,name,created_at) VALUES
        ('${USER_WRITE}','lifecycle-write@example.test','Lifecycle writer',now()),
        ('${USER_READ}','lifecycle-read@example.test','Lifecycle reader',now());
      INSERT INTO membership (id,space_id,user_id,role,permission,created_at) VALUES
        ('01990000-0000-7000-8000-000000029067','${SPACE_A}','${USER_WRITE}','member','write',now()),
        ('01990000-0000-7000-8000-000000029068','${SPACE_A}','${USER_READ}','member','read',now());
      INSERT INTO project (id,space_id,name,key_prefixes,created_at) VALUES
        ('${PROJECT_A}','${SPACE_A}','lifecycle-project-a',ARRAY['DEV'],now()),
        ('${PROJECT_B}','${SPACE_B}','lifecycle-project-b',ARRAY['DEV'],now());
      ${questionFixtureSeedSql(USER_WRITE, PROJECT_A, SPACE_A)}
      INSERT INTO lifecycle_change
        (id,space_id,project_id,task_key,attempt,mode,created_at,updated_at)
      VALUES
        ('01990000-0000-7000-8000-000000029070','${SPACE_B}','${PROJECT_B}','DEV-B',1,'default',now(),now());
      INSERT INTO lifecycle_stage_attempt
        (id,space_id,project_id,change_id,stage,attempt,status,epoch,created_at,updated_at)
      VALUES
        ('01990000-0000-7000-8000-000000029071','${SPACE_B}','${PROJECT_B}',
         '01990000-0000-7000-8000-000000029070','open',1,'done',1,now(),now());
      INSERT INTO lifecycle_resource
        (id,space_id,project_id,change_id,machine,kind,desired,observed,epoch,created_at,updated_at)
      VALUES
        ('01990000-0000-7000-8000-000000029072','${SPACE_B}','${PROJECT_B}',
         '01990000-0000-7000-8000-000000029070','${MACHINE}','tree','present','present',1,now(),now());
      INSERT INTO lifecycle_claim
        (id,space_id,project_id,resource_id,holder_kind,holder_id,machine,created_at)
      VALUES
        ('01990000-0000-7000-8000-000000029073','${SPACE_B}','${PROJECT_B}',
         '01990000-0000-7000-8000-000000029072','session','proof','${MACHINE}',now());
      `,
    )
  })

  afterAll(() => {
    succeeds(
      'postgres',
      'postgres',
      `DELETE FROM question_mutation_audit WHERE space_id='${SPACE_A}';
       DELETE FROM question WHERE space_id='${SPACE_A}';
       DELETE FROM hub_task WHERE space_id='${SPACE_A}';
       DELETE FROM lifecycle_claim WHERE space_id IN ('${SPACE_A}','${SPACE_B}');
       DELETE FROM lifecycle_resource WHERE space_id IN ('${SPACE_A}','${SPACE_B}');
       DELETE FROM lifecycle_stage_attempt WHERE space_id IN ('${SPACE_A}','${SPACE_B}');
       DELETE FROM lifecycle_change WHERE space_id IN ('${SPACE_A}','${SPACE_B}');
       DELETE FROM task_flow_stage WHERE project_id='${PROJECT_A}';
       DELETE FROM task_flow WHERE project_id='${PROJECT_A}';
       DELETE FROM workflow_version WHERE space_id='${SPACE_A}';
       DELETE FROM workflow WHERE space_id='${SPACE_A}';
       DELETE FROM step_catalogue_version WHERE space_id='${SPACE_A}';
       DELETE FROM step_catalogue WHERE space_id='${SPACE_A}';
       DELETE FROM seq WHERE project_id IN ('${PROJECT_A}','${PROJECT_B}');
       DELETE FROM project WHERE id IN ('${PROJECT_A}','${PROJECT_B}');
       DELETE FROM membership WHERE space_id IN ('${SPACE_A}','${SPACE_B}');
       DELETE FROM machine WHERE user_id='${USER_WRITE}';
       DELETE FROM "user" WHERE id IN ('${USER_WRITE}','${USER_READ}');
       DELETE FROM space WHERE id IN ('${SPACE_A}','${SPACE_B}');`,
    )
  })

  test('a stale epoch cannot renew, release, or append after another writer takes', async () => {
    const change = await openTestChange({
      ...tenant,
      projectId: PROJECT_A,
      taskKey: 'DEV-TWO-WRITER',
      mode: 'default',
    })
    const first = await takeLifecycleLease({
      ...tenant,
      id: change.id,
      session: 'writer-a',
      machine: MACHINE,
      ttlSeconds: 30,
    })
    expect(first?.epoch).toBe(1)
    succeeds(
      'postgres',
      'postgres',
      `UPDATE lifecycle_change SET lease_until=now()-interval '1 second' WHERE id='${change.id}';`,
    )
    const second = await takeLifecycleLease({
      ...tenant,
      id: change.id,
      session: 'writer-b',
      machine: MACHINE,
      ttlSeconds: 30,
    })
    expect(second?.epoch).toBe(2)

    expect(
      await renewLifecycleLease({
        ...tenant,
        id: change.id,
        session: 'writer-a',
        epoch: 1,
        ttlSeconds: 30,
      }),
    ).toBeNull()
    expect(
      await releaseLifecycleLease({ ...tenant, id: change.id, session: 'writer-a', epoch: 1 }),
    ).toBe(false)
    expect(
      await writeLifecycleAttempt({
        ...tenant,
        changeId: change.id,
        session: 'writer-a',
        epoch: 1,
        stage: 'open',
        attempt: 1,
        status: 'pending',
      }),
    ).toBeNull()

    expect(
      await renewLifecycleLease({
        ...tenant,
        id: change.id,
        session: 'writer-b',
        epoch: 2,
        ttlSeconds: 30,
      }),
    ).not.toBeNull()
    expect(
      await writeLifecycleAttempt({
        ...tenant,
        changeId: change.id,
        session: 'writer-b',
        epoch: 2,
        stage: 'open',
        attempt: 1,
        status: 'pending',
      }),
    ).not.toBeNull()
    expect(
      await releaseLifecycleLease({ ...tenant, id: change.id, session: 'writer-b', epoch: 2 }),
    ).toBe(true)
  })

  test('exactly one concurrent take wins a free change', async () => {
    const change = await openTestChange({
      ...tenant,
      projectId: PROJECT_A,
      taskKey: 'DEV-CONCURRENT',
      mode: 'default',
    })
    const results = await Promise.all([
      takeLifecycleLease({
        ...tenant,
        id: change.id,
        session: 'concurrent-a',
        machine: MACHINE,
        ttlSeconds: 30,
      }),
      takeLifecycleLease({
        ...tenant,
        id: change.id,
        session: 'concurrent-b',
        machine: MACHINE,
        ttlSeconds: 30,
      }),
    ])
    expect(results.filter(Boolean)).toHaveLength(1)
  })

  test('attempt transitions preserve omitted diagnostics and allow explicit clearing', async () => {
    const change = await openTestChange({
      ...tenant,
      projectId: PROJECT_A,
      taskKey: 'DEV-ATTEMPT-FIELDS',
      mode: 'default',
    })
    const lease = await takeLifecycleLease({
      ...tenant,
      id: change.id,
      session: 'attempt-writer',
      machine: MACHINE,
      ttlSeconds: 30,
    })
    const endedAt = '2026-12-15T20:00:00.000Z'
    await writeLifecycleAttempt({
      ...tenant,
      changeId: change.id,
      session: 'attempt-writer',
      epoch: lease!.epoch,
      stage: 'open',
      attempt: 1,
      status: 'running',
    })
    await writeLifecycleAttempt({
      ...tenant,
      changeId: change.id,
      session: 'attempt-writer',
      epoch: lease!.epoch,
      stage: 'open',
      attempt: 1,
      status: 'failed',
      error: 'failed detail',
      remedy: 'retry later',
      waitName: 'approval',
      waitPayload: { answer: 42 },
      endedAt,
    })
    const preserved = await writeLifecycleAttempt({
      ...tenant,
      changeId: change.id,
      session: 'attempt-writer',
      epoch: lease!.epoch,
      stage: 'open',
      attempt: 1,
      status: 'compensated',
    })
    expect(preserved).toMatchObject({
      error: 'failed detail',
      remedy: 'retry later',
      waitName: 'approval',
      waitPayload: { answer: 42 },
      endedAt,
    })

    const waiting = await writeLifecycleAttempt({
      ...tenant,
      changeId: change.id,
      session: 'attempt-writer',
      epoch: lease!.epoch,
      stage: 'plan',
      attempt: 1,
      status: 'pending',
      waitName: 'clear-me',
      waitPayload: { clear: true },
    })
    expect(waiting).not.toBeNull()
    const cleared = await writeLifecycleAttempt({
      ...tenant,
      changeId: change.id,
      session: 'attempt-writer',
      epoch: lease!.epoch,
      stage: 'plan',
      attempt: 1,
      status: 'waiting',
      error: null,
      remedy: null,
      waitName: null,
      waitPayload: null,
      endedAt: null,
    })
    expect(cleared).toMatchObject({
      error: null,
      remedy: null,
      waitName: null,
      waitPayload: null,
      endedAt: null,
    })
  })

  test('failed-after-land uses the latest forward attempt and stage counts honor since', async () => {
    const failed = await openTestChange({
      ...tenant,
      projectId: PROJECT_A,
      taskKey: 'DEV-FAILED-FORWARD',
      mode: 'default',
    })
    const recovered = await openTestChange({
      ...tenant,
      projectId: PROJECT_A,
      taskKey: 'DEV-RECOVERED-FORWARD',
      mode: 'default',
    })
    const prePivot = await openTestChange({
      ...tenant,
      projectId: PROJECT_A,
      taskKey: 'DEV-PRE-PIVOT',
      mode: 'default',
    })
    for (const [change, attempts] of [
      [failed, [{ stage: 'release', attempt: 1, status: 'failed' }]],
      [
        recovered,
        [
          { stage: 'release', attempt: 1, status: 'failed' },
          { stage: 'release', attempt: 2, status: 'done' },
        ],
      ],
      [prePivot, [{ stage: 'gate', attempt: 1, status: 'failed' }]],
    ] as const) {
      const session = `stage-failure-${change.taskKey}`
      const lease = await takeLifecycleLease({
        ...tenant,
        id: change.id,
        session,
        machine: MACHINE,
        ttlSeconds: 30,
      })
      for (const attempt of attempts)
        expect(
          await writeLifecycleAttempt({
            ...tenant,
            changeId: change.id,
            session,
            epoch: lease!.epoch,
            ...attempt,
          }),
        ).not.toBeNull()
    }
    const listed = await listLifecycleChanges({
      ...tenant,
      projectId: PROJECT_A,
      failedAfterLand: true,
      limit: 20,
    })
    expect(listed.map((change) => change.id)).toContain(failed.id)
    expect(listed.map((change) => change.id)).not.toContain(recovered.id)
    expect(listed.map((change) => change.id)).not.toContain(prePivot.id)
    expect(
      await listLifecycleStageFailures({
        ...tenant,
        projectId: PROJECT_A,
        since: new Date(Date.now() - 60_000).toISOString(),
      }),
    ).toEqual(
      expect.arrayContaining([
        { stage: 'gate', failed: 1 },
        { stage: 'release', failed: 2 },
      ]),
    )
  })

  test('resource intents are fenced, idempotent, machine-owned, and paged', async () => {
    const change = await openTestChange({
      ...tenant,
      projectId: PROJECT_A,
      taskKey: 'DEV-RESOURCES',
      mode: 'default',
    })
    const lease = await takeLifecycleLease({
      ...tenant,
      id: change.id,
      session: 'resource-writer',
      machine: MACHINE,
      ttlSeconds: 30,
    })
    const input = {
      ...tenant,
      changeId: change.id,
      session: 'resource-writer',
      epoch: lease!.epoch,
      machine: MACHINE,
      kind: 'tree' as const,
      path: '/tmp/resource-tree',
      branch: 'DEV-RESOURCES-orch-change',
      desired: 'present' as const,
      observed: 'unknown' as const,
    }
    const first = await writeLifecycleResourceIntent(input)
    const repeated = await writeLifecycleResourceIntent(input)
    expect(first.kind).toBe('ok')
    expect(repeated).toEqual(first)

    const stale = await writeLifecycleResourceIntent({
      ...input,
      kind: 'database',
      path: null,
      epoch: lease!.epoch - 1,
    })
    expect(stale).toEqual({ kind: 'fenced' })
    const staleCount = psql(
      'postgres',
      'postgres',
      `SELECT count(*) FROM lifecycle_resource WHERE change_id='${change.id}' AND kind='database';`,
    )
    expect(staleCount.stdout).toBe('0')

    if (first.kind !== 'ok') throw new Error('resource intent was not recorded')
    expect(
      await writeLifecycleResourceObservation({
        ...tenant,
        id: first.resource.id,
        session: 'resource-writer',
        epoch: lease!.epoch,
        machine: 'another-machine',
        observed: 'present',
      }),
    ).toEqual({ kind: 'wrong-machine' })
    const observed = await writeLifecycleResourceObservation({
      ...tenant,
      id: first.resource.id,
      session: 'resource-writer',
      epoch: lease!.epoch,
      machine: MACHINE,
      observed: 'present',
      undo: { start: 21_000, size: 10 },
    })
    expect(observed.kind).toBe('ok')
    if (observed.kind === 'ok') {
      expect(observed.resource.observedAt).not.toBeNull()
      expect(observed.resource.undo).toEqual({ start: 21_000, size: 10 })
    }

    const childInput = {
      ...input,
      parentId: first.resource.id,
      name: 'ports',
      kind: 'ports' as const,
      path: null,
      undo: { start: null, size: 10 },
    }
    const child = await writeLifecycleResourceIntent(childInput)
    expect(await writeLifecycleResourceIntent(childInput)).toEqual(child)
    await expect(
      writeLifecycleResourceIntent({
        ...input,
        parentId: first.resource.id,
        kind: 'database',
        path: null,
      }),
    ).rejects.toThrow('lifecycle_resource_child_name_check')

    for (const kind of ['database', 'ports'] as const)
      expect(
        (
          await writeLifecycleResourceIntent({
            ...input,
            kind,
            path: `/${kind}`,
          })
        ).kind,
      ).toBe('ok')
    const firstPage = pageRecordItems(
      await listLifecycleResources({ ...tenant, changeId: change.id, limit: 2 }),
      2,
      (item) => item.id,
      false,
      (value) => value,
    )
    expect(firstPage.items).toHaveLength(2)
    expect(firstPage.nextCursor).not.toBeNull()
    const secondPage = pageRecordItems(
      await listLifecycleResources({
        ...tenant,
        changeId: change.id,
        limit: 2,
        after: firstPage.nextCursor,
      }),
      2,
      (item) => item.id,
      false,
      (value) => value,
    )
    expect(secondPage.items).toHaveLength(2)
    expect(secondPage.nextCursor).toBeNull()
  })

  test('claims are machine-fenced, idempotent, clearable, and paged', async () => {
    const change = await openTestChange({
      ...tenant,
      projectId: PROJECT_A,
      taskKey: 'DEV-CLAIMS',
      mode: 'default',
    })
    const lease = await takeLifecycleLease({
      ...tenant,
      id: change.id,
      session: 'claim-writer',
      machine: MACHINE,
      ttlSeconds: 30,
    })
    const tree = await writeLifecycleResourceIntent({
      ...tenant,
      changeId: change.id,
      session: 'claim-writer',
      epoch: lease!.epoch,
      machine: MACHINE,
      kind: 'tree',
      path: '/tmp/claim-tree',
      desired: 'present',
      observed: 'present',
    })
    if (tree.kind !== 'ok') throw new Error('claim tree was not recorded')
    const claimInput = {
      ...tenant,
      resourceId: tree.resource.id,
      holderKind: 'attempt' as const,
      holderId: 'run-a',
      machine: MACHINE,
    }
    expect(await takeLifecycleClaim({ ...claimInput, machine: 'another-machine' })).toEqual({
      kind: 'wrong-machine',
      changeId: tree.resource.changeId,
      machine: MACHINE,
    })
    const first = await takeLifecycleClaim(claimInput)
    expect(await takeLifecycleClaim(claimInput)).toEqual(first)
    if (first.kind !== 'ok') throw new Error('claim was not recorded')
    expect(
      await clearLifecycleClaim({
        ...tenant,
        id: first.claim.id,
        machine: 'another-machine',
      }),
    ).toEqual({ kind: 'wrong-machine', changeId: tree.resource.changeId, machine: MACHINE })
    const cleared = await clearLifecycleClaim({ ...tenant, id: first.claim.id, machine: MACHINE })
    expect(await clearLifecycleClaim({ ...tenant, id: first.claim.id, machine: MACHINE })).toEqual(
      cleared,
    )
    for (const holderId of ['run-b', 'run-c', 'run-d'])
      await takeLifecycleClaim({ ...claimInput, holderId })
    const firstPage = pageRecordItems(
      await listLifecycleClaims({ ...tenant, resourceId: tree.resource.id, limit: 2 }),
      2,
      (item) => item.id,
      false,
      (value) => value,
    )
    expect(firstPage.items).toHaveLength(2)
    expect(firstPage.nextCursor).not.toBeNull()
    const secondPage = pageRecordItems(
      await listLifecycleClaims({
        ...tenant,
        resourceId: tree.resource.id,
        limit: 2,
        after: firstPage.nextCursor,
      }),
      2,
      (item) => item.id,
      false,
      (value) => value,
    )
    expect(secondPage.items).toHaveLength(1)
  })

  test('close is fenced, names resources left, and repeats only with the same outcome', async () => {
    const change = await openTestChange({
      ...tenant,
      projectId: PROJECT_A,
      taskKey: 'DEV-CLOSE',
      mode: 'default',
    })
    const write = {
      ...tenant,
      id: change.id,
      session: 'closer',
      outcome: 'done' as const,
      epoch: 0,
    }
    expect(await closeLifecycleChange(write)).toMatchObject({ kind: 'fenced' })
    const lease = await takeLifecycleLease({ ...write, machine: MACHINE, ttlSeconds: 30 })
    expect(await closeLifecycleChange(write)).toMatchObject({ kind: 'fenced' })

    const active = { ...write, epoch: lease!.epoch }
    const intent = {
      ...active,
      changeId: change.id,
      machine: MACHINE,
      kind: 'tree' as const,
      observed: 'absent' as const,
      desired: 'present' as const,
      path: '/trees/closing',
    }
    const tree = await writeLifecycleResourceIntent(intent)
    if (tree.kind !== 'ok') throw new Error('tree intent missing')
    expect(await closeLifecycleChange(active)).toMatchObject({
      kind: 'resources-left',
      resources: ['tree /trees/closing'],
    })
    expect(
      await writeLifecycleResourceObservation({
        ...intent,
        id: tree.resource.id,
        desired: 'released',
      }),
    ).toMatchObject({ kind: 'ok' })
    expect(await closeLifecycleChange(active)).toEqual({ kind: 'ok' })
    const closed = await getLifecycleChange(active)
    expect(closed).toMatchObject({
      outcome: 'done',
      ownerSession: null,
      ownerMachine: null,
      leaseUntil: null,
    })
    expect(await closeLifecycleChange(active)).toEqual({ kind: 'ok' })
    expect(await getLifecycleChange(active)).toEqual(closed)
    expect(await closeLifecycleChange({ ...active, outcome: 'abandoned' })).toMatchObject({
      kind: 'different-outcome',
    })
    expect(
      await listLifecycleChanges({
        ...tenant,
        projectId: PROJECT_A,
        taskKey: change.taskKey,
        open: true,
        limit: 1,
      }),
    ).toEqual([])

    const cleanup = await takeLifecycleLease({ ...write, machine: MACHINE, ttlSeconds: 30 })
    const repeatedIntent = { ...intent, epoch: cleanup!.epoch }
    expect(await writeLifecycleResourceIntent(repeatedIntent)).toEqual({ kind: 'closed' })
    expect(
      await writeLifecycleResourceIntent({ ...repeatedIntent, desired: 'released' }),
    ).toMatchObject({ kind: 'ok', resource: { id: tree.resource.id } })

    const orphan = {
      ...intent,
      epoch: cleanup!.epoch,
      kind: 'database' as const,
      path: '/db/orphan',
    }
    expect(await writeLifecycleResourceIntent(orphan)).toEqual({ kind: 'closed' })
    expect(await writeLifecycleResourceIntent({ ...orphan, desired: 'released' })).toMatchObject({
      kind: 'ok',
    })
  })

  test('a resource observation waits behind a close and is fenced', async () => {
    const change = await openTestChange({
      ...tenant,
      projectId: PROJECT_A,
      taskKey: 'DEV-CLOSE-RACE',
      mode: 'default',
    })
    const owner = {
      ...tenant,
      id: change.id,
      session: 'race-closer',
      machine: MACHINE,
      ttlSeconds: 30,
    }
    const lease = await takeLifecycleLease(owner)
    const write = { ...owner, epoch: lease!.epoch }
    const tree = await writeLifecycleResourceIntent({
      ...write,
      changeId: change.id,
      kind: 'tree',
      observed: 'unknown',
      desired: 'released',
    })
    if (tree.kind !== 'ok') throw new Error('tree intent missing')
    const observation = { ...write, id: tree.resource.id, observed: 'absent' as const }
    await writeLifecycleResourceObservation(observation)

    let closing: ReturnType<typeof closeLifecycleChange> | undefined
    let observing: ReturnType<typeof writeLifecycleResourceObservation> | undefined
    try {
      await recordPool(tenant.url).begin(async (tx) => {
        await bindTenant(tx, tenant)
        await tx`SELECT id FROM lifecycle_change WHERE id=${change.id}::uuid FOR UPDATE`
        closing = closeLifecycleChange({ ...write, outcome: 'done' })
        await expectLifecycleLockWait(tx, 'clock_timestamp() AS live')
        observing = writeLifecycleResourceObservation({ ...observation, observed: 'present' })
        await expectLifecycleLockWait(tx, 'FOR SHARE OF c')
      })
      expect(await closing).toEqual({ kind: 'ok' })
      expect(await observing).toEqual({ kind: 'fenced' })
    } finally {
      await Promise.allSettled([closing, observing])
    }
  })

  test('another space sees none of the four lifecycle tables', () => {
    const results = [
      asSpace(
        RECORD_ACTOR_ROLE,
        'actor-password',
        SPACE_A,
        `SELECT count(*) FROM lifecycle_change WHERE space_id='${SPACE_B}';`,
      ),
      asSpace(
        RECORD_ACTOR_ROLE,
        'actor-password',
        SPACE_A,
        `SELECT count(*) FROM lifecycle_stage_attempt WHERE space_id='${SPACE_B}';`,
      ),
      asSpace(
        RECORD_ACTOR_ROLE,
        'actor-password',
        SPACE_A,
        `SELECT count(*) FROM lifecycle_resource WHERE space_id='${SPACE_B}';`,
      ),
      asSpace(
        RECORD_ACTOR_ROLE,
        'actor-password',
        SPACE_A,
        `SELECT count(*) FROM lifecycle_claim WHERE space_id='${SPACE_B}';`,
      ),
    ]
    for (const result of results) {
      expect(result.code, result.stderr).toBe(0)
      expect(result.stdout).toBe('0')
    }
  })

  test('an actor without write membership cannot insert', () => {
    const result = psql(
      RECORD_ACTOR_ROLE,
      'actor-password',
      `SET app.space_id='${SPACE_A}'; SET app.user_id='${USER_READ}';
       INSERT INTO lifecycle_change
         (id,space_id,project_id,task_key,attempt,mode,created_at,updated_at)
       VALUES ('01990000-0000-7000-8000-000000029079','${SPACE_A}','${PROJECT_A}',
         'DEV-READ-ONLY',1,'default',now(),now());`,
    )
    expect(result.code).not.toBe(0)
    expect(result.stderr).toContain('violates row-level security policy')
  })

  test('an actor without write membership cannot insert a lifecycle claim', () => {
    const result = psql(
      RECORD_ACTOR_ROLE,
      'actor-password',
      `SET app.space_id='${SPACE_A}'; SET app.user_id='${USER_READ}';
       INSERT INTO lifecycle_claim
         (id,space_id,project_id,resource_id,holder_kind,holder_id,machine,created_at)
       VALUES ('01990000-0000-7000-8000-000000029080','${SPACE_A}','${PROJECT_A}',
         '01990000-0000-7000-8000-000000029072','attempt','forbidden','${MACHINE}',now());`,
    )
    expect(result.code).not.toBe(0)
    expect(result.stderr).toContain('row-level security')
  })
  test('simultaneous opens allocate distinct numbers and simultaneous assignments name the winner', async () => {
    const sessions = ['flow-a', 'flow-b']
    const flows = await Promise.all(
      sessions.map((session) =>
        openLifecycleFlow({ ...tenant, projectId: PROJECT_A, session, machine: MACHINE }),
      ),
    )
    expect(new Set(flows.map((flow) => flow.number)).size).toBe(2)
    for (const flow of flows) {
      expect(flow).toMatchObject({ taskKey: null, kind: null, currentStage: 'explore', epoch: 1 })
      expect(flow.currentAt).not.toBeNull()
    }
    const results = await Promise.all(
      flows.map((flow, index) =>
        assignLifecycleFlow({
          ...tenant,
          id: flow.id,
          session: sessions[index]!,
          epoch: flow.epoch,
          taskKey: 'DEV-FLOW-RACE',
          kind: 'feature',
        }),
      ),
    )
    const winner = results.find((result) => result.kind === 'ok')
    expect(winner?.change).toMatchObject({
      taskKey: 'DEV-FLOW-RACE',
      currentStage: 'open',
      kind: 'feature',
    })
    expect(results).toContainEqual({ kind: 'task-has-flow', number: winner!.change.number! })
    expect(flows.find((flow) => flow.id === winner?.change.id)?.number).toBe(winner!.change.number)
    const legacyOpen = { ...tenant, projectId: PROJECT_A, mode: 'default' }
    expect(await openLifecycleChange({ ...legacyOpen, taskKey: 'DEV-FLOW-RACE' })).toEqual({
      kind: 'task-has-flow',
      number: winner!.change.number!,
    })
    const legacyOnly = { ...legacyOpen, taskKey: 'DEV-OPEN-LEGACY' }
    expect(await openTestChange(legacyOnly)).toMatchObject({ number: null, attempt: 1 })
    expect(await openTestChange(legacyOnly)).toMatchObject({ number: null, attempt: 2 })
  })

  const app = new Hono()
  registerRecordLifecycleRoutes(
    app as never,
    { ...lifecycle, ...moves },
    {
      scope: () => tenant,
      noSpace: () => new Response(null, { status: 403 }),
      writeError: (context, error) =>
        renderRecordApiRefusal(context, error) ?? context.json({ error: String(error) }, 500),
    },
  )
  const request: RecordClientRequest = async (path, options) => {
    const response = await app.request(path, { method: options?.method, body: options?.body })
    const body = await response.json()
    if (options?.acceptedError?.status === response.status)
      return options.acceptedError.schema(body)
    if (!response.ok) throw recordApiError(body, response.status)
    return body as never
  }
  lifecycleClientContract(
    () => recordLifecycleClient(request),
    () => PROJECT_A,
    (id) => {
      succeeds(
        'postgres',
        'postgres',
        `UPDATE lifecycle_change SET lease_until=now()-interval '1 second' WHERE id='${id}'`,
      )
    },
    (id, updatedAt) => {
      succeeds(
        'postgres',
        'postgres',
        `UPDATE lifecycle_stage_attempt SET updated_at='${updatedAt}' WHERE id='${id}'`,
      )
    },
    () => {
      const [workflow, catalogue, workflowVersionId, catalogueVersionId] = Array.from(
        { length: 4 },
        newRecordId,
      )
      succeeds(
        'postgres',
        'postgres',
        `
        INSERT INTO workflow(id,space_id,slug,created_at,updated_at)
          VALUES ('${workflow}','${SPACE_A}','move-${workflow}',now(),now());
        INSERT INTO workflow_version(id,space_id,workflow_id,n,status,definition,author,reason,created_at,updated_at)
          VALUES ('${workflowVersionId}','${SPACE_A}','${workflow}',1,'production','{}','test','fixture',now(),now());
        INSERT INTO step_catalogue(id,space_id,slug,created_at,updated_at)
          VALUES ('${catalogue}','${SPACE_A}','move-${catalogue}',now(),now());
        INSERT INTO step_catalogue_version(id,space_id,catalogue_id,n,status,definition,author,reason,created_at,updated_at)
          VALUES ('${catalogueVersionId}','${SPACE_A}','${catalogue}',1,'production','{}','test','fixture',now(),now());
      `,
      )
      return {
        workflowVersionId: workflowVersionId!,
        catalogueVersionId: catalogueVersionId!,
        arguments: {},
        stepPlan: [],
      }
    },
    (table, verb) => {
      succeeds(
        'postgres',
        'postgres',
        `
        CREATE FUNCTION fail_move() RETURNS trigger LANGUAGE plpgsql AS
          $$ BEGIN RAISE EXCEPTION 'forced lifecycle move failure'; END; $$;
        CREATE TRIGGER fail_move BEFORE ${verb} ON ${table} FOR EACH ROW EXECUTE FUNCTION fail_move();
      `,
      )
      return () =>
        succeeds(
          'postgres',
          'postgres',
          `DROP TRIGGER fail_move ON ${table}; DROP FUNCTION fail_move();`,
        )
    },
    undefined,
    postgresFlowQuestions(tenant),
    postgresFlowText(tenant, PROJECT_A, (...args) => succeeds(...args)),
    (input, number, pin, withQuestion) => {
      const flow = newRecordId()
      succeeds(
        'postgres',
        'postgres',
        `
        INSERT INTO task_flow
          (id,space_id,project_id,state,opening_machine_id,updated_machine_id,revision,created_at,updated_at)
        VALUES ('${flow}','${SPACE_A}','${PROJECT_A}','open','${machineId()}','${machineId()}',1,now(),now());
        INSERT INTO task_flow_stage
          (id,space_id,flow_record_id,project_id,number,workflow,mode,workflow_key,session_id,
           workflow_version_id,catalogue_version_id,arguments,active_ordinal,active_slug,state,
           closed_step_notes,total_steps,opened_machine_id,last_advanced_machine_id,revision,created_at,updated_at)
        VALUES ('${input.cursorId}','${SPACE_A}','${flow}','${PROJECT_A}',${number},'plan-task','feature',
          '${input.taskKey}','conversion-owner','${pin.workflowVersionId}','${pin.catalogueVersionId}','{}',
          0,'start','running','[]',1,'${machineId()}','${machineId()}',1,now(),now());
      `,
      )
      if (withQuestion)
        succeeds(
          'postgres',
          'postgres',
          `
        INSERT INTO question
          (id,space_id,project_id,machine_id,revision,asked_at,question,workflow_cursor_record_id,withheld_fields,created_at,updated_at)
        VALUES ('${newRecordId()}','${SPACE_A}','${PROJECT_A}','${machineId()}',1,now(),'Continue this plan?',
          '${input.cursorId}','[]',now(),now());
      `,
        )
    },
  )

  test('schema constrains unkeyed flows, kinds, round identity, and open numbered changes', () => {
    const insert = (rows: string) => `
      INSERT INTO lifecycle_change
        (id,space_id,project_id,task_key,number,attempt,mode,current_stage,kind,outcome)
      SELECT gen_random_uuid(),'${SPACE_A}','${PROJECT_A}', key,number,attempt,'default',stage,kind,outcome
      FROM (VALUES ${rows}) AS test(key,number,attempt,stage,kind,outcome)
    `
    const cases = [
      ["(NULL,NULL::integer,1,'explore',NULL,NULL)", 'lifecycle_change_unkeyed_explore_check'],
      ['(NULL,201,1,NULL,NULL,NULL)', 'lifecycle_change_unkeyed_explore_check'],
      ["(NULL,201,1,'open',NULL,NULL)", 'lifecycle_change_unkeyed_explore_check'],
      ["(NULL,201,1,'explore','fix',NULL)", 'lifecycle_change_kind_check'],
      ["('DEV-C1',201,1,'open',NULL,NULL)", 'lifecycle_change_kind_check'],
      ["('DEV-C1',NULL::integer,1,'open','fix',NULL)", 'lifecycle_change_kind_check'],
      ["('DEV-C1',201,1,'open','invalid',NULL)", 'lifecycle_change_kind_check'],
      ["('DEV-C1',201,1,'typo','fix',NULL)", 'lifecycle_change_current_stage_check'],
      [
        "('DEV-C1',201,1,'open','fix','done'),('DEV-C2',201,1,'open','fix','done')",
        'lifecycle_change_number_attempt_unique',
      ],
      [
        "('DEV-C1',201,1,'open','fix',NULL),('DEV-C2',201,2,'open','fix',NULL)",
        'lifecycle_change_open_number_unique',
      ],
      [
        "('DEV-C1',201,1,'open','fix',NULL),('DEV-C1',202,2,'open','fix',NULL)",
        'lifecycle_change_open_task_unique',
      ],
      [
        "('DEV-C1',NULL::integer,1,'open',NULL,NULL),('DEV-C1',NULL,1,'open',NULL,NULL)",
        'lifecycle_change_task_attempt_unique',
      ],
    ]
    for (const [rows, constraint] of cases) {
      const result = psql('postgres', 'postgres', insert(rows!))
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain(constraint!)
    }
    const legacyRows =
      "('DEV-C1',NULL::integer,1,'open',NULL,NULL),('DEV-C1',NULL,2,'open',NULL,NULL)"
    expect(psql('postgres', 'postgres', `BEGIN; ${insert(legacyRows)}; ROLLBACK;`).code).toBe(0)
  })

  test('legacy insert and attempt shapes remain valid and backfill takes the furthest stage', async () => {
    const backfill = await Bun.file(
      new URL(
        '../../../shared/record/migrations/20261230202100_dev_3121_lifecycle_stage_backfill/migration.sql',
        import.meta.url,
      ),
    ).text()
    const id = '01990000-0000-7000-8000-000000029090'
    const withoutAttempts = '01990000-0000-7000-8000-000000029091'
    const change = (key: string, rowId: string) =>
      `('${rowId}','${SPACE_A}','${PROJECT_A}','${key}',1,'default',now(),now())`
    const result = succeeds(
      'postgres',
      'postgres',
      `
      BEGIN;
      INSERT INTO lifecycle_change (id,space_id,project_id,task_key,attempt,mode,created_at,updated_at)
      VALUES ${change('DEV-OLD', id)}, ${change('DEV-OLD-EMPTY', withoutAttempts)};
      INSERT INTO lifecycle_stage_attempt
        (id,space_id,project_id,change_id,stage,attempt,status,epoch,created_at,updated_at)
      SELECT gen_random_uuid(),'${SPACE_A}','${PROJECT_A}','${id}', stage,1,'done',1,now(),now()
      FROM (VALUES ('review'),('plan')) AS attempts(stage);
      ${backfill}
      UPDATE lifecycle_change SET outcome='done',owner_session=NULL,owner_machine=NULL,lease_until=NULL
      WHERE id='${id}';
      SELECT task_key,current_stage,number,kind,outcome FROM lifecycle_change
      WHERE id IN ('${id}','${withoutAttempts}') ORDER BY id;
      ROLLBACK;
    `,
    )
    expect(result.split('\n')).toEqual(['DEV-OLD|review|||done', 'DEV-OLD-EMPTY||||'])
  })
})
