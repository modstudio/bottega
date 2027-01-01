import { expect, test } from 'bun:test'
import { scanCurrentFlowReads, scanCurrentFlowSources } from './check-current-flow-reads.ts'

test('the production tree matches the current-flow read baseline', () => {
  expect(scanCurrentFlowSources().violations).toEqual([])
})

test.each([
  ['store.listOpenStages({ project })', 'listOpenStages'],
  ["client.taskFlow({ read: 'open-for-session' })", 'open-for-session selector'],
  [
    "database.query(`SELECT number FROM workflow_cursor WHERE state IN ('running', 'awaiting-ruling')`)",
    'direct open cursor SQL',
  ],
])('refuses a direct read in %s', (contents, read) => {
  const path = 'orchestrator/src/session/new-reader.ts'
  expect(scanCurrentFlowReads({ [path]: contents }).violations).toContain(`${path}: ${read}`)
})

test('refuses more reads and new read names in a baselined workflow file', () => {
  const path = 'orchestrator/src/workflow/workflow-lease-renewal.ts'
  const contents = `
    await store.listOpenStages({ project })
    await store.listOpenStages({ sessionId })
    await store.stageByHandle(project, cursor)
  `
  const { violations } = scanCurrentFlowReads({ [path]: contents })
  expect(violations).toContain(`${path}: listOpenStages has 2 reads, engine baseline allows 1`)
  expect(violations).toContain(`${path}: stageByHandle has 1 reads, engine baseline allows 0`)
})

test('refuses a read in a new workflow file', () => {
  const path = 'orchestrator/src/workflow/new-reader.ts'
  const { violations } = scanCurrentFlowReads({
    [path]: 'store.latestStageForTask({ project, workflowKey })',
  })
  expect(violations).toContain(`${path}: latestStageForTask has 1 reads, engine baseline allows 0`)
})

test('reports a stale exception when its file is removed', () => {
  const { violations } = scanCurrentFlowReads({})
  expect(violations).toContain(
    'orchestrator/src/cleanup/cleanup-sweep-context.ts: remove stale exception for stageByRecordId',
  )
})

test('requires lowering a baseline count when a workflow file drops a read', () => {
  const path = 'orchestrator/src/workflow/task-flow.ts'
  const { violations } = scanCurrentFlowReads({ [path]: 'store.openStageForTask(key)' })
  expect(violations).toContain(
    `${path}: lower the engine baseline for openStageForTask from 2 to 1`,
  )
})

test('refuses a workflow name comparison and allows a compose remedy', () => {
  const path = 'hub/src/example.ts'
  const comparison = "cursor.workflow === 'ship-task'"
  const { violations } = scanCurrentFlowReads({
    [path]: `${comparison}\nconst remedy = "Use workflow === 'ship-task' to explain an old refusal"`,
  })
  expect(violations.filter((item) => item.startsWith(path))).toEqual([
    `${path}: decide through workflow/work-phase.ts (${comparison})`,
  ])
})

test.each([
  "const SHIP = 'ship-task'\nif (cursor.workflow === SHIP) ship()",
  "const names = { ship: 'ship-task' }\nif (workflow === names.ship) ship()",
  "const names = ['ship-task', 'fix-defect']\nnames.includes(workflow)",
  "switch (workflow) { case 'ship-task': ship() }",
  "const { workflow: slug } = cursor\nif (slug === 'ship-task') ship()",
  "const names = ['explore']\nnames.includes(workflow)",
  "switch (workflow) { case 'explore': look() }",
])('refuses a workflow name kept one step away: %s', (source) => {
  const path = 'orchestrator/src/workflow/example.ts'
  const { violations } = scanCurrentFlowReads({ [path]: source })
  expect(violations.filter((item) => item.startsWith(path))).toHaveLength(1)
})
