import { expect, test } from 'bun:test'
import { writableDb } from './database/db.ts'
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
