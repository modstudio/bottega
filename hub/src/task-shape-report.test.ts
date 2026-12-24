import { expect, test } from 'bun:test'
import { installRefusalPass } from './refusal-pass-port.ts'
import { assertTaskShape, setTaskShapeCommand } from './task-shape-check.ts'
import { formatTaskShapeReport, measureTaskShape } from './task-shape-report.ts'

const body = '## Objective\n\nWhat.\n\n## Acceptance criteria\n\n- [ ] Done.'

test('the measure counts by status and leaves tracker descriptions unjudged', () => {
  const report = measureTaskShape([
    { title: 'ok', body, source: 'local', status_category: 'open' },
    { title: 'x'.repeat(81), body: null, source: 'local', status_category: 'open' },
    { title: 'ok', body: null, source: 'mcp', status_category: 'done' },
  ])
  expect(report.byStatus.open).toEqual({ tasks: 2, breaking: 1, title: 1, description: 1 })
  expect(report.byStatus.done).toEqual({ tasks: 1, breaking: 0, title: 0, description: 0 })
  expect(formatTaskShapeReport(report)).toContain('descriptions not judged: 1 tracker tasks')
})

test('a refused write names the rule and the command, and an override passes its code', () => {
  const write = { title: 'x'.repeat(81) }
  expect(() => assertTaskShape(write, setTaskShapeCommand('DEV-1'))).toThrow(
    /at most 80[\s\S]*task\.title-shape[\s\S]*task set DEV-1 --title/,
  )
  installRefusalPass({
    pass: (code) => code === 'task.title-shape',
    remedy: () => ({ kind: 'edit', text: 'override' }),
  })
  try {
    expect(() => assertTaskShape(write, setTaskShapeCommand('DEV-1'))).not.toThrow()
  } finally {
    installRefusalPass(null)
  }
})
