import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { resolvedRecordOrigin } from '../../../shared/record-api-url.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { addProject } from '../../test/fixtures/offline-branch-landing.ts'
import {
  createMemoryRecordApiClient,
  installRecordApiClient,
} from '../../test/fixtures/record-api.ts'
import { addRun } from '../../test/fixtures/store.ts'
import { db } from '../database/db.ts'
import { migratedTestDatabase } from '../database/test-database.fixture.ts'
import type { Project } from '../project/projects.ts'
import { rememberProjectSpace } from '../project-space-cache.ts'
import type { RecordTaskFlowClient } from '../record/record-api-client-task-flow.ts'
import { type HubTaskReference, taskKeyMap } from '../workflow/workflow-task-reference.ts'
import {
  deriveRunLinks,
  formatRunTaskLinkReport,
  linkRunTasks,
  type RunLinkFacts,
} from './run-task-linking.ts'

const project = (name: string, path: string, recordId = `${name}-id`, keyPrefixes: string[] = []) =>
  ({
    recordId,
    name,
    path,
    stack: null,
    canon: false,
    retiredAt: null,
    settings: { keyPrefixes },
  }) as Project

const task = (key: string, projectName = 'alpha'): HubTaskReference => ({
  key,
  record_id: `${key}-id`,
  project: projectName,
})

const facts = (overrides: Partial<RunLinkFacts> = {}): RunLinkFacts => ({
  record_id: 'run-1',
  job: 'implement',
  launch_key: null,
  review_ref: null,
  branch: null,
  cwd: null,
  launch_cwd: null,
  probe: 0,
  parent_run_record_id: null,
  task_record_id: null,
  project_record_id: null,
  ...overrides,
})

describe('run link derivation', () => {
  test('uses an exact launch key before review and branch tokens', () => {
    const rows = [task('DEV-1'), task('DEV-2'), task('DEV-3')]
    expect(
      deriveRunLinks(
        [facts({ launch_key: 'DEV-1', review_ref: 'review/DEV-2', branch: 'DEV-3-work' })],
        taskKeyMap(rows),
        [project('alpha', '/work/alpha', 'alpha-id', ['DEV'])],
      )[0],
    ).toMatchObject({ task_record_id: 'DEV-1-id', task_source: 'launch_key' })
  })

  test('uses the first known key token in the review ref', () => {
    expect(
      deriveRunLinks(
        [facts({ review_ref: 'review/MISSING-9/DEV-2', branch: 'DEV-3-work' })],
        taskKeyMap([task('DEV-2'), task('DEV-3')]),
        [project('alpha', '/work/alpha', 'alpha-id', ['DEV'])],
      )[0],
    ).toMatchObject({ task_record_id: 'DEV-2-id', task_source: 'review_ref' })
  })

  test('uses a known branch key token after earlier sources yield none', () => {
    expect(
      deriveRunLinks(
        [facts({ launch_key: 'missing DEV-1', review_ref: 'none', branch: 'topic/DEV-3-work' })],
        taskKeyMap([task('DEV-1'), task('DEV-3')]),
        [project('alpha', '/work/alpha', 'alpha-id', ['DEV'])],
      )[0],
    ).toMatchObject({ task_record_id: 'DEV-3-id', task_source: 'branch' })
  })

  test('a turn inherits a root task resolved in the same pass', () => {
    const root = facts({ record_id: 'root', launch_key: 'DEV-4' })
    const turn = facts({ record_id: 'turn', parent_run_record_id: 'root' })
    const result = deriveRunLinks([turn, root], taskKeyMap([task('DEV-4')]), [
      project('alpha', '/work/alpha', 'alpha-id', ['DEV']),
    ])
    expect(result.find((row) => row.record_id === 'turn')).toMatchObject({
      task_record_id: 'DEV-4-id',
      task_source: 'turn',
    })
  })

  test('derives a registered project from the newly linked task', () => {
    expect(
      deriveRunLinks([facts({ launch_key: 'DEV-5' })], taskKeyMap([task('DEV-5')]), [
        project('alpha', '/work/alpha', 'alpha-id', ['DEV']),
      ])[0],
    ).toMatchObject({ project_record_id: 'alpha-id', project_source: 'task-project' })
  })

  test('uses the longest project path on a path-segment boundary', () => {
    expect(
      deriveRunLinks([facts({ cwd: '/work/alpha/component/src' })], new Map(), [
        project('alpha', '/work/alpha'),
        project('component', '/work/alpha/component'),
      ])[0],
    ).toMatchObject({ project_record_id: 'component-id', project_source: 'cwd' })
    expect(
      deriveRunLinks([facts({ cwd: '/work/alphax' })], new Map(), [
        project('alpha', '/work/alpha'),
      ])[0],
    ).toEqual({ record_id: 'run-1' })
  })

  test('matches an encoded scratchpad project only on a dash boundary', () => {
    expect(
      deriveRunLinks([facts({ cwd: '/tmp/session/-Users-sam-Projects-alpha/work' })], new Map(), [
        project('prefix', '/Users/sam/Projects/al'),
        project('alpha', '/Users/sam/Projects/alpha'),
      ])[0],
    ).toMatchObject({ project_record_id: 'alpha-id', project_source: 'scratchpad-cwd' })
    expect(
      deriveRunLinks([facts({ cwd: '/tmp/session/-Users-sam-Projects-alx/work' })], new Map(), [
        project('prefix', '/Users/sam/Projects/al'),
      ])[0],
    ).toEqual({ record_id: 'run-1' })
  })

  test('never overwrites links and never links a probe', () => {
    const result = deriveRunLinks(
      [
        facts({ task_record_id: 'existing-task', project_record_id: 'existing-project' }),
        facts({ record_id: 'probe', probe: 1, launch_key: 'DEV-6', cwd: '/work/alpha' }),
      ],
      taskKeyMap([task('DEV-6')]),
      [project('alpha', '/work/alpha')],
    )
    expect(result[0]).toEqual({ record_id: 'run-1' })
    expect(result[1]).toMatchObject({ record_id: 'probe' })
  })

  test('scopes a shared key to the project derived from cwd', () => {
    const registered = [project('alpha', '/work/alpha'), project('beta', '/work/beta')]
    const tasks = taskKeyMap([
      { ...task('SHARED-1', 'alpha'), record_id: 'task-alpha' },
      { ...task('SHARED-1', 'beta'), record_id: 'task-beta' },
      { ...task('BETA-2', 'beta'), record_id: 'task-beta-only' },
    ])

    expect(
      deriveRunLinks(
        [facts({ cwd: '/work/alpha/src', launch_key: 'SHARED-1' })],
        tasks,
        registered,
      )[0],
    ).toMatchObject({ task_record_id: 'task-alpha', project_record_id: 'alpha-id' })
    expect(
      deriveRunLinks(
        [facts({ cwd: '/work/alpha/src', launch_key: 'BETA-2' })],
        tasks,
        registered,
      )[0],
    ).not.toHaveProperty('task_record_id')
  })
})

describe('hosted run task linking', () => {
  test('links a record-joined question when its local workflow cursor is absent', async () => {
    const database = migratedTestDatabase()
    const projectId = newRecordId()
    const stageId = newRecordId()
    const flowId = newRecordId()
    const questionId = newRecordId()
    database
      .query(
        `INSERT INTO project (record_id,name,path,stack,settings)
         VALUES (?,'hosted-question-link','/work/hosted-question-link','bun','{"space":"hosted-question-space","keyPrefixes":["HOSTED"]}')`,
      )
      .run(projectId)
    database
      .query('INSERT INTO record_install_binding (id,bound_at,record_origin) VALUES (1,?,?)')
      .run('2026-11-10T00:00:00.000Z', resolvedRecordOrigin())
    rememberProjectSpace(database, 'hosted-question-link', 'hosted-question-space')
    const questions: Record<string, unknown>[] = [
      {
        id: questionId,
        number: 991,
        workflowCursorRecordId: stageId,
        workflowKey: 'HOSTED-1',
        workflowTaskId: null,
        projectId,
        machineId: newRecordId(),
        revision: 1,
        askedAt: '2026-11-10T00:00:00.000Z',
        question: 'question',
        askedVia: 'live',
        createdAt: '2026-11-10T00:00:00.000Z',
        updatedAt: '2026-11-10T00:00:00.000Z',
      },
    ]
    const memory = createMemoryRecordApiClient({
      questions,
      taskFlowStages: [
        {
          flow: {
            id: flowId,
            projectId,
            taskId: null,
            taskKey: null,
            state: 'open',
            openStageRecordId: stageId,
            openStageCount: 1,
            openingMachineId: newRecordId(),
            updatedMachineId: newRecordId(),
            revision: 1,
            createdAt: '2026-11-10T00:00:00.000Z',
            updatedAt: '2026-11-10T00:00:00.000Z',
          },
          stage: {
            id: stageId,
            flowRecordId: flowId,
            projectId,
            projectName: 'hosted-question-link',
            number: 991,
            workflow: 'flow',
            mode: 'default',
            workflowKey: 'HOSTED-1',
            instanceId: '',
            sessionId: null,
            workflowVersionId: newRecordId(),
            workflowVersionNumber: 1,
            catalogueVersionId: newRecordId(),
            catalogueVersionNumber: 1,
            arguments: {},
            activeOrdinal: 0,
            activeSlug: 'step',
            state: 'running',
            closedStepNotes: [],
            question: null,
            autonomy: null,
            enforcement: 'floors',
            totalSteps: 1,
            openedMachineId: newRecordId(),
            takenOverFromMachineId: null,
            lastAdvancedMachineId: newRecordId(),
            revision: 1,
            createdAt: '2026-11-10T00:00:00.000Z',
            updatedAt: '2026-11-10T00:00:00.000Z',
          },
        },
      ],
      taskFlowProjectSpaces: { [projectId]: 'hosted-question-space' },
    })
    const taskFlowClient = {
      ...memory,
      whoami: async () => ({
        user: { id: 'hosted-question-user' },
        activeSpaceId: 'hosted-question-space',
        personalSpaceId: 'hosted-question-space',
        memberships: [
          { space_id: 'hosted-question-space', slug: 'hosted-question', permission: 'write' },
        ],
      }),
    }
    installRecordApiClient(taskFlowClient)

    const report = await linkRunTasks(
      { dryRun: false },
      {
        database,
        hubReader: async () => [
          { key: 'HOSTED-1', record_id: 'hosted-task-id', project: 'hosted-question-link' },
        ],
        taskFlowClient,
      },
    )

    expect(report.local_task_links.question).toEqual({
      linked: 1,
      unlinkable: 0,
      unmatched_keys: {},
    })
    expect(
      (await memory.readQuestions!({ read: 'by-id', ids: [questionId] })).items,
    ).toContainEqual(
      expect.objectContaining({ workflow_task_record_id: 'hosted-task-id', revision: 2 }),
    )
    expect(database.query('SELECT * FROM question').all()).toEqual([])
    installRecordApiClient(null)
    database.close()
  })

  test('an adoption failure leaves run and other local task links unwritten', async () => {
    const database = migratedTestDatabase()
    const projectId = newRecordId()
    const runId = newRecordId()
    database
      .query(
        `INSERT INTO project (record_id,name,path,stack,settings)
         VALUES (?,'hosted-link-failure','/work/hosted-link-failure','bun','{"space":"hosted-link-space"}')`,
      )
      .run(projectId)
    database
      .query(
        `INSERT INTO run
         (record_id,number,started_at,agent,job,prompt_sha,spec_sha,prompt_bytes,prompt_head,status,
          latency_ms,probe,turn,transport,project_record_id,launch_key)
         VALUES (?,992,'t','codex','implement','sha','spec',1,'head','ok',1,0,1,'cli',?,'FAIL-1')`,
      )
      .run(runId, projectId)
    database
      .query('INSERT INTO record_install_binding (id,bound_at,record_origin) VALUES (1,?,?)')
      .run('2026-11-10T00:00:00.000Z', resolvedRecordOrigin())
    database.exec('PRAGMA foreign_keys=OFF')
    try {
      database
        .query(
          `INSERT INTO workflow_cursor
          (record_id,number,project,project_record_id,workflow_slug,mode_slug,workflow_key,instance_id,
           workflow_version_record_id,catalogue_version_record_id,args,ordinal,step_slug,state,closed,total_steps,created_at,updated_at)
         VALUES ('cursor-hosted-failure',992,'hosted-link-failure',?,'flow','default','FAIL-1','',
                 'workflow-version','catalogue-version','{}',0,'step','running','[]',1,'t','t')`,
        )
        .run(projectId)
      database
        .query(
          `INSERT INTO question
          (record_id,number,workflow_cursor_record_id,workflow_key,asked_at,question,asked_via)
         VALUES ('question-hosted-failure',992,'cursor-hosted-failure','FAIL-1','t','question','live')`,
        )
        .run()
      database
        .query(
          `INSERT INTO presence
          (session_id,harness,role,machine,project,project_record_id,cwd,current_task_key,last_seen)
         VALUES ('hosted-failure-session','claude','architect','machine','hosted-link-failure',?,
                 '/work/hosted-link-failure','FAIL-1','t')`,
        )
        .run(projectId)
    } finally {
      database.exec('PRAGMA foreign_keys=ON')
    }
    const flowId = newRecordId()
    rememberProjectSpace(database, 'hosted-link-failure', 'hosted-link-space')
    const memory = createMemoryRecordApiClient({
      taskFlowStages: [
        {
          flow: {
            id: flowId,
            projectId,
            taskId: null,
            taskKey: null,
            state: 'open',
            openStageRecordId: 'cursor-hosted-failure',
            openStageCount: 1,
            openingMachineId: newRecordId(),
            updatedMachineId: newRecordId(),
            revision: 1,
            createdAt: '2026-11-10T00:00:00.000Z',
            updatedAt: '2026-11-10T00:00:00.000Z',
          },
          stage: {
            id: 'cursor-hosted-failure',
            flowRecordId: flowId,
            projectId,
            projectName: 'hosted-link-failure',
            number: 992,
            workflow: 'flow',
            mode: 'default',
            workflowKey: 'FAIL-1',
            instanceId: '',
            sessionId: null,
            workflowVersionId: 'workflow-version',
            workflowVersionNumber: 1,
            catalogueVersionId: 'catalogue-version',
            catalogueVersionNumber: 1,
            arguments: {},
            activeOrdinal: 0,
            activeSlug: 'step',
            state: 'running',
            closedStepNotes: [],
            question: null,
            autonomy: null,
            enforcement: 'floors',
            totalSteps: 1,
            openedMachineId: newRecordId(),
            takenOverFromMachineId: null,
            lastAdvancedMachineId: newRecordId(),
            revision: 1,
            createdAt: '2026-11-10T00:00:00.000Z',
            updatedAt: '2026-11-10T00:00:00.000Z',
          },
        },
      ],
    })
    const taskFlowClient: RecordTaskFlowClient = {
      ...memory,
      whoami: async () => ({
        user: { id: 'hosted-link-user' },
        activeSpaceId: 'hosted-link-space',
        personalSpaceId: 'hosted-link-space',
        memberships: [{ space_id: 'hosted-link-space', slug: 'hosted-link', permission: 'write' }],
      }),
      adoptTaskFlow: async () => {
        throw new Error('hosted adoption failed')
      },
    }

    await expect(
      linkRunTasks(
        { dryRun: false },
        {
          hubReader: async () => [
            { key: 'FAIL-1', record_id: 'task-hosted-failure', project: 'hosted-link-failure' },
          ],
          taskFlowClient,
          database,
        },
      ),
    ).rejects.toThrow('hosted adoption failed')

    expect(database.query('SELECT task_record_id FROM run WHERE record_id=?').get(runId)).toEqual({
      task_record_id: null,
    })
    expect(
      database
        .query(
          `SELECT
          (SELECT task_record_id FROM workflow_cursor WHERE record_id='cursor-hosted-failure') cursor_task,
          (SELECT workflow_task_record_id FROM question WHERE record_id='question-hosted-failure') question_task,
          (SELECT current_task_record_id FROM presence WHERE session_id='hosted-failure-session') presence_task`,
        )
        .get(),
    ).toEqual({ cursor_task: null, question_task: null, presence_task: null })
    database.close()
  })
})

describe('run task linking service', () => {
  test('scopes every task-key link to the run or workflow project', async () => {
    const alphaId = addProject('scoped-alpha', '/work/scoped-alpha')
    const betaId = addProject('scoped-beta', '/work/scoped-beta')
    const gammaId = addProject('scoped-gamma', '/work/scoped-gamma')
    const registered = [
      project('scoped-alpha', '/work/scoped-alpha', alphaId),
      project('scoped-beta', '/work/scoped-beta', betaId),
      project('scoped-gamma', '/work/scoped-gamma', gammaId),
    ]
    const reader = async (projectName: string) =>
      projectName === 'scoped-gamma'
        ? []
        : [{ key: 'SAME-1', record_id: `task-${projectName}`, project: projectName }]

    const runIds = new Map<string, string>()
    for (const [projectName, projectId] of [
      ['scoped-alpha', alphaId],
      ['scoped-beta', betaId],
    ] as const) {
      for (const source of ['launch_key', 'review_ref', 'branch'] as const) {
        const runId = addRun({ agent: 'codex', job: 'implement', projectRecordId: projectId })
        const value = source === 'launch_key' ? 'SAME-1' : `topic/SAME-1-work`
        db().query(`UPDATE run SET ${source}=? WHERE record_id=?`).run(value, runId)
        runIds.set(`${projectName}:${source}`, runId)
      }
    }
    const missingRunId = addRun({
      agent: 'codex',
      job: 'implement',
      projectRecordId: gammaId,
    })
    db().query('UPDATE run SET launch_key=? WHERE record_id=?').run('SAME-1', missingRunId)
    const migrationSql = readFileSync(
      new URL('../../migrations/0167_run_task_or_project.sql', import.meta.url),
      'utf8',
    )
    const insertTriggerSql = migrationSql.split('--> statement-breakpoint')[0]!
    db().exec('DROP TRIGGER run_require_task_or_project_insert')
    let ambiguousRunId: string
    try {
      ambiguousRunId = addRun({ agent: 'codex', job: 'implement', projectRecordId: null })
    } finally {
      db().exec(insertTriggerSql)
    }
    db().query('UPDATE run SET launch_key=? WHERE record_id=?').run('SAME-1', ambiguousRunId)

    const insertRef = db().query(
      `INSERT INTO port_ref (record_id,task_key,target_project_record_id,note,created_at)
       VALUES (?,?,?,?, 't')`,
    )
    insertRef.run('scoped-ref-alpha', 'SAME-1', alphaId, 'alpha')
    insertRef.run('scoped-ref-beta', 'SAME-1', betaId, 'beta')

    const report = await linkRunTasks(
      { dryRun: false },
      { registeredProjects: registered, hubReader: reader },
    )

    for (const projectName of ['scoped-alpha', 'scoped-beta']) {
      for (const source of ['launch_key', 'review_ref', 'branch']) {
        expect(
          db()
            .query<{ task_record_id: string | null }, [string]>(
              'SELECT task_record_id FROM run WHERE record_id=?',
            )
            .get(runIds.get(`${projectName}:${source}`)!)?.task_record_id,
        ).toBe(`task-${projectName}`)
      }
    }
    expect(
      db()
        .query<{ task_record_id: string | null }, [string]>(
          'SELECT task_record_id FROM run WHERE record_id=?',
        )
        .get(missingRunId)?.task_record_id,
    ).toBeNull()
    expect(
      db()
        .query<{ task_record_id: string | null }, [string]>(
          'SELECT task_record_id FROM run WHERE record_id=?',
        )
        .get(ambiguousRunId)?.task_record_id,
    ).toBeNull()
    expect(report.task_links_by_source).toMatchObject({ launch_key: 2, review_ref: 2, branch: 2 })
    expect(report.keys_naming_task_in_other_project['SAME-1']).toBe(2)
    expect(report.local_task_links.port_ref).toEqual({
      linked: 2,
      unlinkable: 0,
      unmatched_keys: {},
    })
  })

  test('enqueues a newly linked terminal run but not a running or already-linked run', async () => {
    const projectId = addProject('link-outbox', '/work/link-outbox')
    const terminalId = addRun({ agent: 'codex', job: 'implement', projectRecordId: projectId })
    const runningId = addRun({
      agent: 'codex',
      job: 'implement',
      status: 'running',
      projectRecordId: projectId,
    })
    const existingTaskId = '01990000-0000-7000-8000-000000009003'
    const linkedId = addRun({
      agent: 'codex',
      job: 'implement',
      taskRecordId: existingTaskId,
      projectRecordId: projectId,
    })
    const updateKey = db().query('UPDATE run SET launch_key=? WHERE record_id=?')
    updateKey.run('LINK-1', terminalId)
    updateKey.run('LINK-2', runningId)
    updateKey.run('LINK-3', linkedId)

    await linkRunTasks(
      { dryRun: false },
      {
        hubReader: async () => [
          {
            key: 'LINK-1',
            record_id: '01990000-0000-7000-8000-000000009001',
            project: 'link-outbox',
          },
          {
            key: 'LINK-2',
            record_id: '01990000-0000-7000-8000-000000009002',
            project: 'link-outbox',
          },
          { key: 'LINK-3', record_id: existingTaskId, project: 'link-outbox' },
        ],
      },
    )

    const outbox = db()
      .query<{ row_id: string; payload: string }, [string, string, string]>(
        `SELECT row_id,payload FROM outbox WHERE kind='run'
         AND row_id IN (?,?,?) ORDER BY row_id`,
      )
      .all(terminalId, runningId, linkedId)
    expect(outbox).toHaveLength(1)
    expect(outbox[0]!.row_id).toBe(terminalId)
    expect(JSON.parse(outbox[0]!.payload)).toMatchObject({
      taskId: '01990000-0000-7000-8000-000000009001',
    })
  })

  test('stamps a newly linked root at the end of its run chain', async () => {
    const projectId = addProject('link-chain', '/work/link-chain')
    const rootId = addRun({
      agent: 'codex',
      job: 'implement',
      projectRecordId: projectId,
      startedAt: '2026-11-01T01:00:00.000Z',
    })
    addRun({
      agent: 'codex',
      job: 'implement',
      projectRecordId: projectId,
      parent: rootId,
      turn: 2,
      startedAt: '2026-11-01T02:00:00.000Z',
      latency: 1_000,
    })
    db().query('UPDATE run SET launch_key=? WHERE record_id=?').run('CHAIN-1', rootId)

    await linkRunTasks(
      { dryRun: false },
      {
        hubReader: async () => [
          {
            key: 'CHAIN-1',
            record_id: '01990000-0000-7000-8000-000000009101',
            project: 'link-chain',
          },
        ],
      },
    )

    const payload = db()
      .query<{ payload: string }, [string]>(
        `SELECT payload FROM outbox WHERE kind='run' AND row_id=? ORDER BY id DESC LIMIT 1`,
      )
      .get(rootId)!
    expect(JSON.parse(payload.payload)).toMatchObject({
      taskId: '01990000-0000-7000-8000-000000009101',
      finishedAt: '2026-11-01T02:00:01.000Z',
    })
  })

  test('writes derived links once and is idempotent', async () => {
    const projectId = addProject('link-write', '/work/link-write')
    db()
      .query('UPDATE project SET settings=? WHERE record_id=?')
      .run(JSON.stringify({ trunk: 'main', keyPrefixes: ['WRITE'] }), projectId)
    const migrationSql = readFileSync(
      new URL('../../migrations/0167_run_task_or_project.sql', import.meta.url),
      'utf8',
    )
    const insertTriggerSql = migrationSql.split('--> statement-breakpoint')[0]!
    db().exec('DROP TRIGGER run_require_task_or_project_insert')
    let runId: string
    try {
      runId = addRun({ agent: 'codex', job: 'implement', projectRecordId: null })
    } finally {
      db().exec(insertTriggerSql)
    }
    db().query('UPDATE run SET launch_key=? WHERE record_id=?').run('WRITE-1', runId)
    const hubReader = async () => [
      { key: 'WRITE-1', record_id: 'write-task-id', project: 'link-write' },
    ]

    const first = await linkRunTasks({ dryRun: false }, { hubReader })
    expect(first.task_links_by_source.launch_key).toBe(1)
    expect(first.project_links_by_source['task-project']).toBe(1)
    expect(
      db().query('SELECT task_record_id,project_record_id FROM run WHERE record_id=?').get(runId),
    ).toEqual({ task_record_id: 'write-task-id', project_record_id: projectId })

    const second = await linkRunTasks({ dryRun: false }, { hubReader })
    expect(second.task_links_by_source).toEqual({
      launch_key: 0,
      review_ref: 0,
      branch: 0,
      turn: 0,
    })
    expect(second.project_links_by_source).toEqual({
      'task-project': 0,
      cwd: 0,
      'scratchpad-cwd': 0,
    })
  })

  test('dry run reports links without writing them', async () => {
    const projectId = addProject('link-dry', '/work/link-dry')
    db()
      .query('UPDATE project SET settings=? WHERE record_id=?')
      .run(JSON.stringify({ trunk: 'main', keyPrefixes: ['DRY'] }), projectId)
    const runId = addRun({ agent: 'codex', job: 'review-lens' })
    db().query('UPDATE run SET launch_key=? WHERE record_id=?').run('DRY-2', runId)
    const orphanId = addRun({ agent: 'codex', job: 'review-lens' })
    db().query('UPDATE run SET launch_key=? WHERE record_id=?').run('GONE-7', orphanId)
    const probeId = addRun({ agent: 'codex', job: 'review-lens', projectRecordId: null, probe: 1 })
    db().query('UPDATE run SET launch_key=? WHERE record_id=?').run('DRY-2', probeId)
    const lostProbeId = addRun({
      agent: 'codex',
      job: 'review-lens',
      projectRecordId: null,
      probe: 1,
    })
    db().query('UPDATE run SET launch_key=? WHERE record_id=?').run('MISSING-3', lostProbeId)

    const report = await linkRunTasks(
      { dryRun: true },
      {
        hubReader: async () => [{ key: 'DRY-2', record_id: 'dry-task-id', project: 'link-dry' }],
      },
    )
    expect(report.task_links_by_source.launch_key).toBe(1)
    expect(report.keys_naming_no_task['GONE-7']).toBe(1)
    expect(report.keys_naming_no_task['DRY-2']).toBeUndefined()
    expect(report.keys_naming_no_task['MISSING-3']).toBe(1)
    expect(db().query('SELECT task_record_id FROM run WHERE record_id=?').get(runId)).toEqual({
      task_record_id: null,
    })
  })

  test('links related task references once and reports unmatched keys per table', async () => {
    const projectId = addProject('related-links', '/work/related-links')
    addRun({ agent: 'codex', job: 'implement', projectRecordId: projectId })
    db().exec('PRAGMA foreign_keys=OFF')
    try {
      db()
        .query(
          `INSERT INTO workflow_cursor
          (record_id,number,project,project_record_id,workflow_slug,mode_slug,workflow_key,instance_id,
           workflow_version_record_id,catalogue_version_record_id,args,ordinal,step_slug,state,closed,total_steps,created_at,updated_at)
         VALUES ('cursor-related',991,'related-links',?,'flow','default','REL-1','','workflow-version','catalogue-version','{}',0,'step','running','[]',1,'t','t')`,
        )
        .run(projectId)
      db()
        .query(
          `INSERT INTO question
          (record_id,number,workflow_cursor_record_id,workflow_key,asked_at,question,asked_via)
         VALUES ('question-related',991,'cursor-related','REL-1','2026-11-10T00:00:00.000Z','question','live')`,
        )
        .run()
      db()
        .query(
          `INSERT INTO port_ref
          (record_id,task_key,target_project_record_id,note,created_at)
         VALUES ('port-related','MISSING-1',?,'note','t')`,
        )
        .run(projectId)
      db()
        .query(
          `INSERT INTO presence
          (session_id,harness,role,machine,project,project_record_id,cwd,current_task_key,last_seen)
         VALUES ('related-session','claude','architect','machine','related-links',?,'/work/related-links','REL-1','t')`,
        )
        .run(projectId)
    } finally {
      db().exec('PRAGMA foreign_keys=ON')
    }
    const hubReader = async () => [
      { key: 'REL-1', record_id: 'related-task-id', project: 'related-links' },
    ]

    const first = await linkRunTasks({ dryRun: false }, { hubReader })
    expect(first.local_task_links).toEqual({
      workflow_cursor: { linked: 1, unlinkable: 0, unmatched_keys: {} },
      question: { linked: 1, unlinkable: 0, unmatched_keys: {} },
      port_ref: { linked: 0, unlinkable: 0, unmatched_keys: { 'MISSING-1': 1 } },
      presence: { linked: 1, unlinkable: 0, unmatched_keys: {} },
    })
    expect(
      db()
        .query(
          `SELECT
          (SELECT task_record_id FROM workflow_cursor WHERE record_id='cursor-related') cursor_task,
          (SELECT workflow_task_record_id FROM question WHERE record_id='question-related') question_task,
          (SELECT revision FROM question WHERE record_id='question-related') question_revision,
          (SELECT COUNT(*) FROM outbox WHERE kind='question' AND row_id='question-related') question_outbox,
          (SELECT current_task_record_id FROM presence WHERE session_id='related-session') presence_task`,
        )
        .get(),
    ).toEqual({
      cursor_task: 'related-task-id',
      question_task: 'related-task-id',
      question_revision: 2,
      question_outbox: 0,
      presence_task: 'related-task-id',
    })

    // A second open stage of the same task stays unlinked, and is reported as such.
    db().exec('PRAGMA foreign_keys=OFF')
    db()
      .query(
        `INSERT INTO workflow_cursor
         (record_id,number,project,project_record_id,workflow_slug,mode_slug,workflow_key,instance_id,
          workflow_version_record_id,catalogue_version_record_id,args,ordinal,step_slug,state,closed,total_steps,created_at,updated_at)
         SELECT 'cursor-second',992,project,project_record_id,workflow_slug,mode_slug,workflow_key,'second',
          workflow_version_record_id,catalogue_version_record_id,args,ordinal,step_slug,state,closed,total_steps,created_at,updated_at
         FROM workflow_cursor WHERE record_id='cursor-related'`,
      )
      .run()
    db().exec('PRAGMA foreign_keys=ON')
    for (const dryRun of [true, false]) {
      const skipped = await linkRunTasks({ dryRun }, { hubReader })
      expect(skipped.local_task_links.workflow_cursor).toEqual({
        linked: 0,
        unlinkable: 1,
        unmatched_keys: {},
      })
      expect(formatRunTaskLinkReport(skipped)).toContain(
        'workflow_cursor task links: 0, unlinkable 1',
      )
    }
    db().query("DELETE FROM workflow_cursor WHERE record_id='cursor-second'").run()

    const second = await linkRunTasks({ dryRun: false }, { hubReader })
    expect(second.local_task_links.workflow_cursor.linked).toBe(0)
    expect(second.local_task_links.question.linked).toBe(0)
    expect(second.local_task_links.presence.linked).toBe(0)
    expect(second.local_task_links.port_ref.unmatched_keys).toEqual({ 'MISSING-1': 1 })
  })

  test('links related task keys shared by projects within each project', async () => {
    const alpha = addProject('ambiguous-alpha', '/work/ambiguous-alpha')
    const beta = addProject('ambiguous-beta', '/work/ambiguous-beta')
    const insert = db().query(
      `INSERT INTO port_ref (record_id,task_key,target_project_record_id,note,created_at)
       VALUES (?,?,?,?, 't')`,
    )
    insert.run('ambiguous-ref-alpha', 'SHARED-1', alpha, 'alpha')
    insert.run('ambiguous-ref-beta', 'SHARED-1', beta, 'beta')

    const report = await linkRunTasks(
      { dryRun: false },
      {
        hubReader: async (project) =>
          project.startsWith('ambiguous-')
            ? [{ key: 'SHARED-1', record_id: `task-${project}`, project }]
            : [],
      },
    )

    expect(report.local_task_links.port_ref).toEqual({
      linked: 2,
      unlinkable: 0,
      unmatched_keys: {},
    })
    expect(
      db()
        .query('SELECT task_record_id FROM port_ref WHERE task_key=? ORDER BY record_id')
        .all('SHARED-1'),
    ).toEqual([
      { task_record_id: 'task-ambiguous-alpha' },
      { task_record_id: 'task-ambiguous-beta' },
    ])
  })

  test('refuses with a project-scoped remedy when the hub reader fails', async () => {
    addProject('link-failure', '/work/link-failure')
    await expect(
      linkRunTasks(
        { dryRun: true },
        { hubReader: async () => Promise.reject(new Error('hub unavailable')) },
      ),
    ).rejects.toThrow(
      `could not read task data for project link-failure: hub unavailable; retry: ${PLATFORM_SLUG} task list --project link-failure --json`,
    )
  })
})
