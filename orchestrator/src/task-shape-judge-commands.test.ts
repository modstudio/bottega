import { expect, test } from 'bun:test'
import { writableDb } from './database/db.ts'
import { upsertProject } from './project/projects.ts'
import { taskShapeJudgeCommand } from './task-shape-judge-commands.ts'

const call = JSON.stringify({
  tool_name: 'mcp__adanim__task_update',
  tool_input: { id: 'a', title: 'x'.repeat(81) },
})

const counted = (): number =>
  writableDb()
    .query<{ n: number }, []>(
      "SELECT COUNT(*) AS n FROM contention WHERE resource_key='write-gate:task.title-shape'",
    )
    .get()!.n

test('a refused write is counted under its code', () => {
  const before = counted()
  expect(taskShapeJudgeCommand(call).status).toBe('refused')
  expect(counted()).toBe(before + 1)
})

test('an override lookup that throws does not pass the write', () => {
  const database = writableDb()
  database.run('ALTER TABLE refusal_override RENAME TO refusal_override_away')
  try {
    expect(taskShapeJudgeCommand(call).status).toBe('refused')
  } finally {
    database.run('ALTER TABLE refusal_override_away RENAME TO refusal_override')
  }
})

const exemptCall = JSON.stringify({
  tool_name: 'mcp__starship__create-task-tool',
  tool_input: { team: 'OPS', summary: 'Ready to Ship', description: '2 packages' },
})

test('the registered project exempts its teams, and an unreadable register exempts none', () => {
  upsertProject({
    recordId: '01a2ab0d-0000-7000-8000-000000000001',
    name: 'starship',
    path: '/nonexistent/starship',
    settings: { tracker: { shapeExemptTeams: ['OPS'] } },
  })
  expect(taskShapeJudgeCommand(exemptCall).status).toBe('unchecked')
  const database = writableDb()
  database.run('ALTER TABLE project RENAME TO project_away')
  try {
    expect(taskShapeJudgeCommand(exemptCall).status).toBe('refused')
  } finally {
    database.run('ALTER TABLE project_away RENAME TO project')
  }
})
