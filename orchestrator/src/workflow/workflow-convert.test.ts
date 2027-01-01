import { expect, spyOn, test } from 'bun:test'
import { newRecordId } from '../../../shared/record-id.ts'
import { installTaskRows } from '../../test/fixtures/task-reader.ts'
import { db } from '../database/db.ts'
import { taskFlowReadStore } from './task-flow-store.ts'
import { installTaskReader, taskReader } from './task-read-port.ts'
import { convertWorkflowPlans } from './workflow-convert.ts'
import { closeCursorResult } from './workflow-cursor-close.ts'
import { getWorkflowStepWithCursor } from './workflow-cursor-serve.ts'
import { seedCurrentWorkflowTreeFixture } from './workflow-store.fixture.ts'
import { composeWorkflow } from './workflows.ts'

test.each([
  ['feature', 'done'],
  ['feature', 'active'],
  ['epic', 'active'],
] as const)(
  'lists, converts, and advances a waiting %s with parent state %s',
  async (kind, parentState) => {
    const database = db()
    const project = 'fixture'
    seedCurrentWorkflowTreeFixture(database, ['plan-task', 'work'], 'conversion fixture')
    database.run('UPDATE project SET settings=json_patch(settings,?) WHERE name=?', [
      JSON.stringify({
        flowTrial: true,
        trunk: 'main',
        gate: 'true',
        release: { rungs: [], mergeMethod: 'squash', requiredChecks: [] },
      }),
      project,
    ])
    const key = 'DEV-90231'
    const taskRecordId = newRecordId()
    const session = newRecordId()
    const id = newRecordId()
    const shape = composeWorkflow('plan-task', project, 'feature', { key }, database, {
      previewOnly: true,
    })
    const previous = {
      n: 3,
      slug: 'research',
      note: 'Existing research',
      at: '2026-12-20T12:00:00.000Z',
      evidence: [{ flag: 'artifact', value: 'existing' }],
    }
    database.run(
      `INSERT INTO workflow_cursor
      (record_id,number,project,project_record_id,workflow_slug,mode_slug,workflow_key,task_record_id,
       instance_id,session_id,workflow_version_record_id,catalogue_version_record_id,args,ordinal,
       step_slug,state,closed,total_steps,created_at,updated_at,revision)
     SELECT ?,17,name,record_id,'plan-task','feature',?,?,'',?,?,?, ?,3,'start','running',?,4,?,?,1
     FROM project WHERE name=?`,
      [
        id,
        key,
        taskRecordId,
        session,
        shape.workflow.record_id,
        shape.catalogue.record_id,
        JSON.stringify({ key }),
        JSON.stringify([previous]),
        previous.at,
        previous.at,
        project,
      ],
    )
    const task = {
      key,
      record_id: taskRecordId,
      project,
      title: 'Waiting plan',
      parent_key: 'DEV-90230',
      status: 'active',
      status_category: 'active',
      last_seen: null,
      opened_at: null,
      has_children: kind === 'epic',
    }
    const descendants =
      kind === 'epic'
        ? [
            {
              ...task,
              key: 'DEV-90232',
              record_id: newRecordId(),
              parent_key: key,
              status: 'done',
              status_category: 'done',
              has_children: false,
            },
          ]
        : []
    installTaskRows([task, ...descendants])
    installTaskReader({
      ...taskReader(),
      lookup: async () => [
        {
          ...task,
          key: 'DEV-90230',
          title: 'Parent',
          status_category: parentState,
          has_children: true,
        },
        { ...task, key: task.key.toLowerCase() },
      ],
      show: async () => ({ task: { ...task, source: 'fixture', body: null } }),
    })
    const log = spyOn(console, 'log').mockImplementation(() => {})
    const reader = taskFlowReadStore(database, undefined, {
      project,
      workflowKey: key,
      taskRecordId,
    })
    try {
      await convertWorkflowPlans({ project, json: true }, database)
      expect(JSON.parse(log.mock.calls.at(-1)![0]).plans).toMatchObject([
        { number: 17, taskKey: key.toLowerCase(), title: 'Waiting plan', action: 'convert', kind },
      ])
      expect(await reader.stageByHandle(project, 17)).toMatchObject({ record_id: id })
      await convertWorkflowPlans({ project, json: true, apply: true }, database)
      const row = await reader.stageByHandle(project, 17)
      expect(row).toMatchObject({ workflow_slug: 'work', mode_slug: kind, step_slug: 'start' })
      expect(JSON.parse(row!.closed)).toContainEqual(
        expect.objectContaining({ ...previous, n: expect.any(Number) }),
      )
      expect(await reader.stageByRecordId(id)).toMatchObject({
        state: 'done',
        workflow_slug: 'plan-task',
      })
      await convertWorkflowPlans({ project, json: true, apply: true }, database)
      expect(JSON.parse(log.mock.calls.at(-1)![0]).plans).toEqual([])
      expect(row?.workflow_key).toBe(key.toLowerCase())
      const context = { session, taskKey: key.toLowerCase(), taskRecordId }
      const served = await getWorkflowStepWithCursor(
        'work',
        project,
        'start',
        {},
        kind,
        context,
        database,
        {},
        17,
      )
      expect(served.slug).toBe('start')
      const outcome = kind === 'epic' ? 'epic-done' : 'ready'
      const status = kind === 'epic' ? 'done' : 'active'
      const advance = (stepOutcome: string) =>
        closeCursorResult(
          {
            project,
            workflow: 'work',
            cursor: 17,
            action: 'next',
            args: {},
            note: 'Started the converted plan.',
            context,
            outcome: stepOutcome,
            evidence: { task: key },
            floorPorts: {
              readTask: () => ({
                key,
                recordId: taskRecordId,
                updatedAt: null,
                status,
                statusCategory: status,
                commentIds: [],
              }),
              resolveCheckout: () => ({
                project,
                checkoutPath: '/fixture',
                headIsTipOrAncestor: true,
                landingBranch: 'main',
              }),
            },
          },
          database,
        )
      expect((await advance(outcome)).stepSlug).toBe(kind === 'epic' ? 'close-task' : 'build')
      if (kind === 'epic') {
        expect(await advance('done')).toMatchObject({ finished: true, cursorNumber: 17 })
        database.run("UPDATE workflow_version SET definition='{}' WHERE record_id=?", [
          row!.workflow_version_record_id,
        ])
        expect(await reader.stageByHandle(project, 17)).toMatchObject({ record_id: id })
      }
    } finally {
      log.mockRestore()
      installTaskRows(null)
    }
  },
)
