/** The shape run end to end: what it reads from each tracker kind and what it records. */
import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { STATE_HOME_ENV } from '../../shared/state-directory.ts'
import type { RegisteredProject } from './projects.ts'
import type { TaskRow } from './task-row.ts'
import { countTaskShape } from './task-shape-run.ts'

const body = '## Objective\n\nWhat.\n\n## Acceptance criteria\n\n- [ ] Done.'
const NOW = new Date('2026-06-30T12:00:00.000Z')
const OLD = '2020-01-01T00:00:00.000Z'
const RECENT = '2026-06-20T00:00:00.000Z'

let state: string
beforeEach(() => {
  state = mkdtempSync(join(tmpdir(), 'task-shape-'))
  mkdirSync(join(state, 'hub'))
})
afterEach(() => rmSync(state, { recursive: true, force: true }))

const row = (key: string, fields: Partial<TaskRow> = {}): TaskRow =>
  ({
    key,
    project: 'app',
    title: 'ok',
    body: null,
    source: 'mcp',
    status_category: 'open',
    updated_at: RECENT,
    closed_at: null,
    ...fields,
  }) as TaskRow

const project = (protocol: string) =>
  ({ name: 'app', settings: { tracker: { protocol, projectId: 'p' } } }) as RegisteredProject

const replies: Record<string, (args: Record<string, unknown>) => unknown> = {
  'cursor-mcp': () => ({ success: true, data: { id: '1', title: 'ok', description: body } }),
  'workspace-mcp': (args) => ({ short_id: args.id, summary: 'ok', description: body }),
  'array-mcp': (args) => [{ key: args.search, title: 'ok', description: body }],
}

async function run(
  tasks: TaskRow[],
  options: {
    protocol?: string
    since?: string
    until?: string
    list?: boolean
    fail?: boolean
  } = {},
) {
  const protocol = options.protocol ?? 'cursor-mcp'
  const calls: [string, Record<string, unknown>][] = []
  const found = await countTaskShape(
    {
      since: options.since,
      until: options.until,
      list: options.list,
      closed: 100,
      calls: 50,
      seconds: 60,
    },
    {
      env: { [STATE_HOME_ENV]: state },
      now: () => NOW,
      tasks: async () => tasks,
      documents: async () => [],
      read: {
        registered: () => [project(protocol)],
        connect: (_project, operation) =>
          operation({
            callTool: async (name, args) => {
              calls.push([name, args as Record<string, unknown>])
              if (options.fail) throw new Error('HTTP 500')
              return replies[protocol]!(args as Record<string, unknown>)
            },
            close: async () => {},
          }),
      },
    },
  )
  return { ...found, calls }
}

const recorded = () => {
  try {
    return JSON.parse(readFileSync(join(state, 'hub', 'task-shape-reads.json'), 'utf8'))
  } catch {
    return null
  }
}

for (const protocol of Object.keys(replies)) {
  test(`a ${protocol} read makes one call for each task in range and none outside it`, async () => {
    const found = await run(
      [
        row('A-1'),
        row('A-2', { updated_at: OLD }),
        row('A-3', { status_category: 'done', updated_at: OLD, closed_at: OLD }),
      ],
      { protocol, list: true },
    )
    expect(found.calls).toHaveLength(1)
    expect(found.calls[0]![0]).not.toContain('comment')
    expect(found.report.unfinished).toMatchObject({ tasks: 1, breaking: 0, unread: 0 })
    expect(found.report.closed).toMatchObject({ tasks: 0, unread: 0 })
    expect(found.unreadReasons).toEqual({})
  })
}

test('a task deleted in its tracker is neither read nor counted, and a canceled one is', async () => {
  const found = await run(
    [
      row('A-1', { status: 'deleted', status_category: 'dropped' }),
      row('A-2', { status: 'canceled', status_category: 'dropped' }),
    ],
    { list: true },
  )
  expect(found.calls).toHaveLength(1)
  expect(found.report.closed).toMatchObject({ tasks: 1, unread: 0 })
  expect(recorded()?.app.closed).toBe(NOW.toISOString())
})

test('a local task makes no tracker call', async () => {
  const found = await run([row('A-1', { source: 'local', body })])
  expect(found.calls).toEqual([])
  expect(found.report.unfinished.tasks).toBe(1)
})

test('a plain run records the open mark though closed tasks are unread', async () => {
  await run([row('A-1'), row('A-2', { status_category: 'done' })])
  expect(recorded()).toEqual({ app: { open: NOW.toISOString() } })
})

test('a run that leaves a description unread records nothing', async () => {
  await run([row('A-1')], { fail: true })
  await run([row('A-1')], { until: '2026-06-30' })
  expect(recorded()).toBeNull()
})

test('one project with an unread description does not stop another from recording', async () => {
  await run([row('A-1'), row('B-1', { project: 'gone' })])
  expect(recorded()).toEqual({ app: { open: NOW.toISOString() } })
})

test('the next run goes back to the last complete read', async () => {
  const last = '2026-04-01T00:00:00.000Z'
  writeFileSync(
    join(state, 'hub', 'task-shape-reads.json'),
    JSON.stringify({ app: { open: last } }),
  )
  const found = await run([row('A-1', { updated_at: '2026-04-02T00:00:00.000Z' })])
  expect(found.range.since).toBe(last)
  expect(found.calls).toHaveLength(1)
  expect(recorded()).toEqual({ app: { open: NOW.toISOString() } })
})

test('a bad flag is refused before anything is read', async () => {
  await expect(run([row('A-1')], { since: 'soon' })).rejects.toThrow('--since')
})

test('a state file that cannot be read is refused by name', async () => {
  writeFileSync(join(state, 'hub', 'task-shape-reads.json'), 'not json')
  await expect(run([row('A-1')])).rejects.toThrow('task-shape-reads.json')
})

test('a record that cannot be saved is reported and the count is kept', async () => {
  // A directory where the temporary file goes: reading works and saving cannot.
  mkdirSync(join(state, 'hub', `task-shape-reads.json.${process.pid}`))
  const found = await run([row('A-1', { source: 'local', body })])
  expect(found.report.unfinished.tasks).toBe(1)
  expect(found.unsaved).toContain('was not saved')
})
