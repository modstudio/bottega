import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { RECORD_ACTOR_ROLE } from '../../../shared/record/schema.ts'
import type * as PostgresRls from '../../test/fixtures/postgres-rls.ts'
import { pageRecordItems } from '../record/record-cursor.ts'
import {
  clearLifecycleClaim,
  listLifecycleChanges,
  listLifecycleClaims,
  listLifecycleResources,
  listLifecycleStageFailures,
  openLifecycleChange,
  releaseLifecycleLease,
  renewLifecycleLease,
  takeLifecycleClaim,
  takeLifecycleLease,
  writeLifecycleAttempt,
  writeLifecycleResourceIntent,
  writeLifecycleResourceObservation,
} from '../record/record-lifecycle.ts'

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
      `DELETE FROM lifecycle_claim WHERE space_id IN ('${SPACE_A}','${SPACE_B}');
       DELETE FROM lifecycle_resource WHERE space_id IN ('${SPACE_A}','${SPACE_B}');
       DELETE FROM lifecycle_stage_attempt WHERE space_id IN ('${SPACE_A}','${SPACE_B}');
       DELETE FROM lifecycle_change WHERE space_id IN ('${SPACE_A}','${SPACE_B}');
       DELETE FROM project WHERE id IN ('${PROJECT_A}','${PROJECT_B}');
       DELETE FROM membership WHERE space_id IN ('${SPACE_A}','${SPACE_B}');
       DELETE FROM "user" WHERE id IN ('${USER_WRITE}','${USER_READ}');
       DELETE FROM space WHERE id IN ('${SPACE_A}','${SPACE_B}');`,
    )
  })

  test('a stale epoch cannot renew, release, or append after another writer takes', async () => {
    const change = await openLifecycleChange({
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
    const change = await openLifecycleChange({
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
    const change = await openLifecycleChange({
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

  test('a full change page carries a cursor that reaches the next page', async () => {
    const opened = []
    for (let index = 0; index < 3; index += 1)
      opened.push(
        await openLifecycleChange({
          ...tenant,
          projectId: PROJECT_A,
          taskKey: 'DEV-PAGED',
          mode: 'default',
        }),
      )
    const read = (after: string | null) =>
      listLifecycleChanges({
        ...tenant,
        projectId: PROJECT_A,
        taskKey: 'DEV-PAGED',
        after,
        limit: 2,
      })
    const first = pageRecordItems(
      await read(null),
      2,
      (item) => item.id,
      false,
      (value) => value,
    )
    expect(first.items.map((item) => item.attempt)).toEqual([1, 2])
    expect(first.nextCursor).toBe(opened[1]!.id)
    const second = pageRecordItems(
      await read(first.nextCursor),
      2,
      (item) => item.id,
      false,
      (value) => value,
    )
    expect(second.items.map((item) => item.attempt)).toEqual([3])
    expect(second.nextCursor).toBeNull()
  })

  test('failed-after-land uses the latest forward attempt and stage counts honor since', async () => {
    const failed = await openLifecycleChange({
      ...tenant,
      projectId: PROJECT_A,
      taskKey: 'DEV-FAILED-FORWARD',
      mode: 'default',
    })
    const recovered = await openLifecycleChange({
      ...tenant,
      projectId: PROJECT_A,
      taskKey: 'DEV-RECOVERED-FORWARD',
      mode: 'default',
    })
    const prePivot = await openLifecycleChange({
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
    const change = await openLifecycleChange({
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
    const change = await openLifecycleChange({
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
})
