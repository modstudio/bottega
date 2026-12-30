import { expect, test } from 'bun:test'
import type { TrackerSource } from '../../shared/trackers.ts'
import type { RegisteredProject } from './projects.ts'
import { installRefusalPass } from './refusal-pass-port.ts'
import type { TaskRow } from './task-row.ts'
import { assertTaskShape, setTaskShapeCommand } from './task-shape-check.ts'
import { readTaskShapeDescriptions } from './task-shape-read.ts'
import { formatTaskShapeReport, type MeasuredTask, measureTaskShape } from './task-shape-report.ts'

const body = '## Objective\n\nWhat.\n\n## Acceptance criteria\n\n- [ ] Done.'

const row = (key: string, fields: Partial<TaskRow & MeasuredTask>): TaskRow =>
  ({
    key,
    project: 'app',
    title: 'ok',
    body: null,
    source: 'mcp',
    status_category: 'open',
    ...fields,
  }) as TaskRow

test('the measure heads with unfinished tasks and lists the longest closed descriptions', () => {
  const report = measureTaskShape(
    [
      row('A-1', { body }),
      row('A-2', { title: 'x'.repeat(81), descriptionUnread: true }),
      row('A-3', { status_category: 'done', body: 'short' }),
      row('A-4', { status_category: 'dropped', body: 'much longer text' }),
      row('A-5', { status_category: 'done', body }),
    ],
    1,
    [],
  )
  expect(report.unfinished).toEqual({
    tasks: 2,
    breaking: 1,
    title: 1,
    description: 0,
    unread: 1,
  })
  expect(report.closed).toMatchObject({ tasks: 3, breaking: 2 })
  expect(report.closedLongest.map((task) => task.key)).toEqual(['A-4'])
  expect(formatTaskShapeReport(report, { list: true })).toContain('A-2')
})

test('a failure that names a credential is redacted from the unread reason', async () => {
  const found = await readTaskShapeDescriptions(
    [row('A-1', {})],
    { calls: 5, seconds: 60, readClosed: false },
    {
      registered: () => [{ name: 'app', settings: {} } as RegisteredProject],
      sourceFor: () =>
        ({
          readText: async () => {
            throw new Error('HTTP 401: Authorization: Bearer fixture-not-a-token')
          },
        }) as Partial<TrackerSource> as TrackerSource,
      connect: (_project, operation) =>
        operation({ callTool: async () => null, close: async () => {} }),
    },
  )
  expect(found.unreadReasons).toEqual({ app: '[redacted]' })
})

test('a ProseMirror description from the tracker is unread and says why', async () => {
  const found = await readTaskShapeDescriptions(
    [row('A-1', {})],
    { calls: 5, seconds: 60, readClosed: false },
    {
      registered: () => [{ name: 'app', settings: {} } as RegisteredProject],
      sourceFor: () =>
        ({
          readText: async (_client, key) => ({
            externalId: null,
            key,
            title: 'ok',
            body: '{"type":"doc","content":[]}',
            comments: [],
          }),
        }) as Partial<TrackerSource> as TrackerSource,
      connect: (_project, operation) =>
        operation({ callTool: async () => null, close: async () => {} }),
    },
  )
  expect(found.tasks[0]).toMatchObject({ descriptionUnread: true })
  expect(found.unreadReasons.app).toContain('ProseMirror')
})

test('a tracker description is read, unfinished first, and a read past the bound is unread', async () => {
  const project = { name: 'app', settings: {} } as RegisteredProject
  const found = await readTaskShapeDescriptions(
    [
      row('A-1', { status_category: 'done' }),
      row('A-2', {}),
      row('A-3', { source: 'local', body: 'kept' }),
    ],
    { calls: 1, seconds: 60, readClosed: true },
    {
      registered: () => [project],
      sourceFor: () =>
        ({
          readText: async (client, key) => {
            await client.callTool('get', { key })
            return { externalId: null, key, title: 'ok', body, comments: [] }
          },
        }) as Partial<TrackerSource> as TrackerSource,
      connect: (_project, operation) =>
        operation({
          callTool: async () => null,
          close: async () => {},
        }),
    },
  )
  expect(found.tasks.map((task) => [task.key, task.body, task.descriptionUnread])).toEqual([
    ['A-1', null, true],
    ['A-2', body, undefined],
    ['A-3', 'kept', undefined],
  ])
  expect(found.unreadReasons.app).toContain('bound')
})

test('a rate-limited read is asked again, and a closed task is not read unless asked', async () => {
  let calls = 0
  const found = await readTaskShapeDescriptions(
    [row('A-1', {}), row('A-2', { status_category: 'done' })],
    { calls: 5, seconds: 60, readClosed: false },
    {
      rateLimitWaitMs: 1,
      registered: () => [{ name: 'app', settings: {} } as RegisteredProject],
      sourceFor: () =>
        ({
          readText: async (client, key) => {
            await client.callTool('get', { key })
            return { externalId: null, key, title: 'ok', body, comments: [] }
          },
        }) as Partial<TrackerSource> as TrackerSource,
      connect: (_project, operation) =>
        operation({
          callTool: async () => {
            if (++calls === 1) throw new Error('HTTP 429: Too many requests')
          },
          close: async () => {},
        }),
    },
  )
  expect(found.tasks[0]).toMatchObject({ body })
  expect(found.tasks[1]).toMatchObject({ descriptionUnread: true })
  expect(calls).toBe(2)
  expect(found.unreadReasons).toEqual({})
})

test('a refused write names the rule and the command, and an override passes its code', () => {
  const write = { title: 'x'.repeat(81) }
  expect(() => assertTaskShape(write, setTaskShapeCommand('DEV-1'))).toThrow(
    /at most 80[\s\S]*task\.title-shape[\s\S]*task set DEV-1 --title[\s\S]*Writing a task/,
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

test('the measure counts the unfinished local tasks holding requirements in both places', () => {
  const sectioned = body.replace('## Acceptance', '## Requirements\n\nRule.\n\n## Acceptance')
  const local = (key: string, fields: Partial<TaskRow>) =>
    row(key, { record_id: key, source: 'local', body: sectioned, ...fields })
  const report = measureTaskShape(
    [
      local('A-1', {}),
      local('A-2', { status_category: 'done' }),
      local('A-3', { body }),
      local('A-4', {}),
      local('A-5', { source: 'mcp' }),
    ],
    0,
    ['A-1', 'A-2', 'A-3', 'A-5']
      .map((id) => ({ task_record_id: id, role: 'requirements' }))
      .concat({ task_record_id: 'A-4', role: 'plan' }),
  )
  expect(report.unfinishedBoth).toEqual(['A-1'])
  expect(formatTaskShapeReport(report)).toContain('1 unfinished tasks hold requirements in both')
})
