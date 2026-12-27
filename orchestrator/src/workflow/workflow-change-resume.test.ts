import { expect, test } from 'bun:test'
import { rebindChangeWorkflowCursor } from './workflow-change-resume.ts'
import { composeWorkflowWithCursor } from './workflow-cursor.ts'
import { args, context, database } from './workflow-cursor-test.fixture.ts'

test('change resume rebinds the matching open cursor to the caller session', async () => {
  const d = database()
  const opened = await composeWorkflowWithCursor(
    'flow',
    'fixture',
    'default',
    args,
    context,
    d,
    {},
    {},
  )
  const changeId = crypto.randomUUID()
  d.query('UPDATE workflow_cursor SET args=? WHERE number=?').run(
    JSON.stringify({ ...args, change: changeId }),
    opened.cursor!.id,
  )

  const result = await rebindChangeWorkflowCursor({
    project: 'fixture',
    changeId,
    session: 'replacement-session',
    database: d,
  })

  expect(result).toMatchObject({
    cursor: opened.cursor!.id,
    step: 'rebase',
    lifecycleStage: 'review',
  })
  expect(
    d
      .query<{ session_id: string }, [number]>(
        'SELECT session_id FROM workflow_cursor WHERE number=?',
      )
      .get(opened.cursor!.id),
  ).toEqual({ session_id: 'replacement-session' })
})
