// concern: work workflow contract shared by the SQLite and Postgres lifecycle stores
import { expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { newRecordId } from '../../../shared/record-id.ts'
import { installTaskShow } from '../../test/fixtures/task-reader.ts'
import { flowCursorStore } from './flow-cursor-store.ts'
import { listedPinnedDefinition } from './flow-read-store.ts'
import type { FlowTaskFixture, WithFlowTaskFixture } from './flow-task-contract.fixture.ts'
import { composeNumberedFlow } from './workflow-compose-flow.ts'
import { closeCursorResult } from './workflow-cursor-close.ts'
import { workflowReadSpaceFor } from './workflow-read-space.ts'
import { parseWorkflowTree } from './workflow-tree.ts'
import { collectWorkflowTree } from './workflow-tree-files.ts'
import { composeWorkflow } from './workflows.ts'

const root = fileURLToPath(new URL('../../..', import.meta.url))
const destination = { destinationSpaceId: '' }

function loadWork({ database, pin }: FlowTaskFixture, project: string) {
  const { workflows, steps, sequences } = parseWorkflowTree(collectWorkflowTree(root))
  const definition = workflows.find(({ slug }) => slug === 'work')!.definition
  const space = workflowReadSpaceFor(database, project)
  database.run('UPDATE workflow SET slug=?, space_id=? WHERE record_id=?', [
    'work',
    space,
    pin.workflowVersionId,
  ])
  database.run('UPDATE step_catalogue SET slug=?, space_id=? WHERE record_id=?', [
    'shared',
    space,
    pin.catalogueVersionId,
  ])
  database.run('UPDATE workflow_version SET definition=?, space_id=? WHERE record_id=?', [
    JSON.stringify(definition),
    space,
    pin.workflowVersionId,
  ])
  database.run('UPDATE step_catalogue_version SET definition=?, space_id=? WHERE record_id=?', [
    JSON.stringify({ steps, sequences }),
    space,
    pin.catalogueVersionId,
  ])
  database.run('UPDATE project SET settings=json_patch(settings, ?) WHERE name=?', [
    JSON.stringify({
      tracker: { protocol: 'hub' },
      docs: { protocol: 'orch-docs' },
      flowTrial: true,
    }),
    project,
  ])
  return definition
}

function workFixture(fixture: FlowTaskFixture, project: string) {
  const { database, record, projectId, pin } = fixture
  loadWork(fixture, project)
  const session = newRecordId()
  const taskRecordId = newRecordId()
  const key = `DEV-${taskRecordId}`.toUpperCase()
  const restore = installTaskShow({
    key,
    record_id: taskRecordId,
    project,
    title: 'Work fixture',
    parent_key: null,
    source: 'fixture',
    status: 'done',
    status_category: 'done',
    last_seen: null,
    body: null,
    opened_at: null,
  })
  const context = {
    session,
    taskRecordId,
    taskKey: key,
    lifecycleClient: record,
    lifecycleDestination: destination,
  }
  const store = flowCursorStore(
    record,
    destination,
    { project, taskRecordId },
    (change) => listedPinnedDefinition(change, project, database)!,
  )
  return {
    key,
    context,
    restore,
    async epicClose(merged: boolean) {
      const flow = await record.openLifecycleFlow(
        { projectId, session, machine: 'fixture-machine' },
        destination,
      )
      const keyed = await record.assignLifecycleFlow(
        { id: flow.id, session, epoch: flow.epoch, taskKey: key, kind: 'epic' },
        destination,
      )
      const mode = merged ? 'feature' : 'epic'
      const work = composeWorkflow('work', project, mode, { key }, database, {
        versionRecordId: pin.workflowVersionId,
        catalogueVersionRecordId: pin.catalogueVersionId,
      })
      const prior = work.steps.slice(0, -1).map(({ slug }, ordinal) => ({
        slug,
        n: ordinal + 1,
        at: flow.createdAt,
        note: 'Completed the prior step.',
        ...(slug === 'merge-pr' ? { outcome: 'merged' } : {}),
      }))
      await store.start(
        keyed,
        { ...pin, mode, arguments: { key }, stepPlan: null },
        { slug: 'close-task', lifecycle: 'close' },
        prior,
      )
      return keyed.number!
    },
    advance(cursor: number, outcome: string) {
      return closeCursorResult(
        {
          action: 'next',
          note: 'Recorded the result.',
          context,
          args: {},
          project,
          cursor,
          outcome,
          evidence: { task: key },
          floorPorts: {
            readTask: () => ({
              key,
              recordId: taskRecordId,
              updatedAt: null,
              status: 'done',
              statusCategory: 'done',
              commentIds: [],
            }),
          },
        },
        database,
      )
    },
  }
}

export function flowWorkContract(project: string, withFixture: WithFlowTaskFixture) {
  test('work closes an epic without a merged pull request', () =>
    withFixture(async (fixture) => {
      const work = workFixture(fixture, project)
      try {
        const cursor = await work.epicClose(false)
        expect(await work.advance(cursor, 'done')).toMatchObject({
          cursorNumber: cursor,
          finished: true,
        })
      } finally {
        work.restore()
      }
    }))

  test('work refuses to record a task after its pull request merged', () =>
    withFixture(async (fixture) => {
      const work = workFixture(fixture, project)
      try {
        const cursor = await work.epicClose(true)
        await expect(work.advance(cursor, 'recorded')).rejects.toThrow(
          'this flow merged a pull request',
        )
      } finally {
        work.restore()
      }
    }))

  test.each([true, false])('work starts a child at the entry its epic covered (%p)', (covered) =>
    withFixture(async (fixture) => {
      const work = workFixture(fixture, project)
      try {
        const composition = composeWorkflow(
          'work',
          project,
          'feature',
          { key: work.key },
          fixture.database,
          {
            versionRecordId: fixture.pin.workflowVersionId,
            catalogueVersionRecordId: fixture.pin.catalogueVersionId,
          },
        )
        const start = composition.steps.findIndex(({ slug }) => slug === 'start')
        const epicClosed = covered
          ? composition.steps.slice(0, start).map(({ slug }, index) => ({
              slug,
              n: index + 1,
              at: new Date().toISOString(),
              note: 'Planned the task.',
            }))
          : []
        const opened = await composeNumberedFlow(
          composition,
          composition.arguments,
          work.context,
          fixture.database,
          async () => {},
          {
            number: 42,
            closed: epicClosed,
          },
        )
        expect(opened.row.step_slug).toBe(covered ? 'start' : 'dedupe')
        if (covered) expect(opened.row.closed).toContain('planned in epic flow 42')
      } finally {
        work.restore()
      }
    }),
  )
}
