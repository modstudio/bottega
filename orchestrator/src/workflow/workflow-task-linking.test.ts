import { expect, test } from 'bun:test'
import { refuseTaskFlowStageConflict } from './task-flow.ts'
import { taskFlowReadStore } from './task-flow-store.ts'
import {
  abandonSelectedWorkflowCursorForClose,
  composeWorkflowWithCursor,
} from './workflow-cursor.ts'
import { database } from './workflow-cursor-test.fixture.ts'
import { linkWorkflowTaskLabel } from './workflow-task-linking.ts'

const KEY = 'DEV-3006'
const TASK = 'task-DEV-3006'
const owner = { session: 'session-one', taskRecordId: TASK, taskStatusCategory: 'done' }

/** One linked open stage, and one open stray carrying the same key with no task record. */
async function blockedPair() {
  const d = database()
  const open = async (branch: string, context: { session: string; taskRecordId?: string }) => {
    const composed = await composeWorkflowWithCursor(
      'flow',
      'fixture',
      'default',
      { key: branch, branch: `${branch}-work`, worktree: `/tmp/${branch}` },
      context,
      d,
      {},
      {},
    )
    return (await taskFlowReadStore(d).stageByHandle('fixture', composed.cursor!.id))!
  }
  const stray = await open('DEV-3006-STRAY', { session: 'session-two' })
  d.query("UPDATE workflow_cursor SET workflow_key=?,instance_id='stray' WHERE record_id=?").run(
    KEY,
    stray.record_id,
  )
  const linked = await open(KEY, owner)
  return { d, linked: linked.id, stray: stray.id }
}

for (const order of [
  ['linked', 'stray'],
  ['stray', 'linked'],
] as const)
  test(`a blocked pair on a done task abandons the ${order[0]} cursor first`, async () => {
    const pair = await blockedPair()
    expect(pair.d.query('SELECT state FROM task_flow WHERE task_record_id=?').get(TASK)).toEqual({
      state: 'done',
    })
    for (const name of order) {
      const row = (await taskFlowReadStore(pair.d).stageByHandle('fixture', pair[name]))!
      await abandonSelectedWorkflowCursorForClose(
        row,
        'unblock',
        { session: row.session_id, workflowKey: KEY, taskRecordId: TASK },
        pair.d,
        { key: KEY },
      )
      expect((await taskFlowReadStore(pair.d).stageByHandle('fixture', pair[name]))!.state).toBe(
        'abandoned',
      )
    }
  })

test('a slot left on a closed stage blocks no compose and links the stray', async () => {
  const pair = await blockedPair()
  pair.d.query("UPDATE workflow_cursor SET state='done' WHERE number=?").run(pair.linked)

  await refuseTaskFlowStageConflict(
    { taskRecordId: TASK, taskKey: KEY, workflow: 'flow', mode: 'default' },
    pair.d,
  )
  await linkWorkflowTaskLabel(pair.d, {
    project: 'fixture',
    workflowKey: KEY,
    taskRecordId: TASK,
  })

  expect((await taskFlowReadStore(pair.d).openStageForTask(TASK))!.id).toBe(pair.stray)
})
