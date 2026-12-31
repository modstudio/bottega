import { expect, test } from 'bun:test'
import { sqliteTaskFlowLocalStore } from './task-flow-store-sqlite.ts'
import { awaitWorkflowRuling, composeWorkflowWithCursor } from './workflow-cursor.ts'
import { ruleWorkflow } from './workflow-cursor-ruling.ts'
import { args, context, database } from './workflow-cursor-test.fixture.ts'
import { attachWorkflowText } from './workflow-text.ts'

const unlinked = { session: 'session-one', taskRecordId: null, workflowKey: args.key }
const linked = { ...unlinked, taskRecordId: context.taskRecordId }

async function unlinkedCursor(d: ReturnType<typeof database>) {
  const { cursor } = await composeWorkflowWithCursor(
    'flow',
    'fixture',
    'default',
    args,
    unlinked,
    d,
    {},
    {},
  )
  const row = () => sqliteTaskFlowLocalStore(d).stageByHandle('fixture', cursor!.id)!
  expect(row().task_record_id).toBeNull()
  return { id: cursor!.id, row }
}

test('await on a numbered cursor links its late-resolved task and parks the question', async () => {
  using d = database()
  const { id, row } = await unlinkedCursor(d)
  await awaitWorkflowRuling(
    'flow',
    'fixture',
    'default',
    args,
    'Which way?',
    linked,
    d,
    async () => {},
    id,
  )
  expect(row()).toMatchObject({ state: 'awaiting-ruling', task_record_id: context.taskRecordId })
})

test('rule on a numbered cursor links its late-resolved task and applies the ruling', async () => {
  using d = database()
  const { id, row } = await unlinkedCursor(d)
  await awaitWorkflowRuling(
    'flow',
    'fixture',
    'default',
    args,
    'Which way?',
    unlinked,
    d,
    async () => {},
    id,
  )
  await ruleWorkflow('flow', 'fixture', 'default', args, 'This way', true, 'cli', linked, d, id)
  expect(row()).toMatchObject({ state: 'running', task_record_id: context.taskRecordId })
})

test('attach-text on a numbered cursor links its late-resolved task and stores the text', async () => {
  using d = database()
  const { id, row } = await unlinkedCursor(d)
  const identity = { project: 'fixture', workflow: 'flow', mode: 'default', key: args.key }
  await attachWorkflowText(identity, id, 'The finding.', linked, d)
  expect(row().task_record_id).toBe(context.taskRecordId)
  expect(d.query('SELECT count(*) n FROM workflow_step_text').get()).toEqual({ n: 1 })
})
