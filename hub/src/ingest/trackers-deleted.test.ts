import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test'
import { TrackerLookupUnverifiable } from '../../../shared/tracker-task-text.ts'
import { type TrackerSource, trackerSourceFor } from '../../../shared/trackers.ts'
import { resetFixtureStore } from '../../test/run-fixtures.ts'
import { db, writeTransaction } from '../db.ts'
import { Mcp } from '../mcp.ts'
import { projectRecordIdFor } from '../project-record-id.ts'
import { collectTrackerSource, ingestTrackers, writeTrackerCache } from './trackers.ts'

const project = 'alpha'
const task = {
  externalId: 'gone-1',
  key: 'ALP-1',
  project,
  parentKey: undefined,
  title: 'Deleted in the tracker',
  status: 'todo',
  category: 'open' as const,
  updatedAt: null,
  assignee: null,
}

const environment = ['BOTTEGA_RECORD_API_URL', 'BOTTEGA_HOSTED_URL'] as const
const saved = environment.map((name) => [name, process.env[name]] as const)
beforeAll(() => {
  for (const name of environment) delete process.env[name]
})
afterAll(() => {
  for (const [name, value] of saved) if (value !== undefined) process.env[name] = value
})
beforeEach(resetFixtureStore)

const listing = (rows: (typeof task)[], lookup: TrackerSource['lookup']): TrackerSource => ({
  project,
  supportsUpdatedSince: false,
  fetch: async () => ({ tasks: [...rows], complete: true, deletedKeys: [] }),
  lookup,
})

const collect = (source: TrackerSource) =>
  collectTrackerSource({ project, prefixes: ['ALP'], source }, [], new Date().toISOString(), {
    callTool: async () => ({}),
  } as never)

const stored = () =>
  db()
    .query<{ status: string; status_category: string }, []>(
      "SELECT status,status_category FROM task WHERE key='ALP-1'",
    )
    .get()

/** The hub's own MCP client against a tracker that answers every call with one tool error. */
async function hubClientAnswering(payload: Record<string, unknown>) {
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async (_input, init) => {
    if (init?.method === 'DELETE') return new Response(null)
    const message = JSON.parse(String(init?.body)) as { id?: number; method: string }
    if (message.method === 'server/discover') return new Response('not found', { status: 404 })
    if (message.method === 'notifications/initialized') return new Response(null)
    const result =
      message.method === 'initialize'
        ? {
            protocolVersion: '2025-11-25',
            capabilities: { tools: {} },
            serverInfo: { name: 'fixture', version: '1' },
          }
        : {
            isError: true,
            structuredContent: payload,
            content: [{ type: 'text', text: JSON.stringify(payload) }],
          }
    return Response.json({ jsonrpc: '2.0', id: message.id, result })
  }) as typeof fetch
  const client = new Mcp('https://tracker.invalid/mcp', 'fixture')
  await client.initialize()
  return {
    client,
    close: async () => {
      await client.close()
      globalThis.fetch = originalFetch
    },
  }
}

const cursor = trackerSourceFor({
  name: project,
  settings: { tracker: { protocol: 'cursor-mcp', projectId: crypto.randomUUID() } },
})!
const cursorLookup = cursor.lookup!

test('a definite not-found retires the record, stops the lookup, and a restore revives it', async () => {
  writeTrackerCache([task], new Date().toISOString(), [])
  const tracker = await hubClientAnswering({
    success: false,
    error: 'Task not found: ALP-1',
    code: 'NOT_FOUND',
  })
  let lookups = 0
  const source: TrackerSource = {
    ...cursor,
    fetch: listing([], undefined).fetch,
    lookup: (_client, key) => {
      lookups++
      return cursorLookup(tracker.client, key)
    },
  }

  try {
    await collect(source)
    expect(stored()).toEqual({ status: 'deleted', status_category: 'dropped' })
    await collect(source)
    expect(lookups).toBe(1)

    await collect(listing([task], source.lookup))
    expect(stored()).toEqual({ status: 'todo', status_category: 'open' })
  } finally {
    await tracker.close()
  }
})

test('a refusal that is not not-found leaves the record unchanged', async () => {
  writeTrackerCache([task], new Date().toISOString(), [])
  const tracker = await hubClientAnswering({
    success: false,
    error: 'Forbidden',
    code: 'FORBIDDEN',
  })
  try {
    await collect({
      ...cursor,
      fetch: listing([], undefined).fetch,
      lookup: (_client, key) => cursorLookup(tracker.client, key),
    })
  } finally {
    await tracker.close()
  }

  expect(stored()).toEqual({ status: 'todo', status_category: 'open' })
})

test.each([
  ['workspace-mcp', { tasks: [] }],
  ['array-mcp', []],
])('a null lookup from %s retires nothing', async (protocol, reply) => {
  writeTrackerCache([task], new Date().toISOString(), [])
  const other = trackerSourceFor({ name: project, settings: { tracker: { protocol } } })!
  const answers: unknown[] = []

  await collect({
    ...other,
    fetch: listing([], undefined).fetch,
    lookup: async (_client, key) => {
      const answer = await other.lookup!({ callTool: async () => reply }, key)
      answers.push(answer)
      return answer
    },
  })

  expect(answers).toEqual([null])
  expect(stored()).toEqual({ status: 'todo', status_category: 'open' })
})

test.each([
  ['a failed call', new Error('timeout')],
  ['an unverifiable reply', new TrackerLookupUnverifiable('cursor-mcp', 'ALP-1')],
])('%s leaves the record unchanged and is asked again', async (_name, failure) => {
  writeTrackerCache([task], new Date().toISOString(), [])
  let lookups = 0
  const source = listing([], async () => {
    lookups++
    throw failure
  })

  await collect(source)
  await collect(source)

  expect(stored()).toEqual({ status: 'todo', status_category: 'open' })
  expect(lookups).toBe(2)
})

test('a retired key named by unlinked work is not backfilled again', async () => {
  writeTrackerCache(
    [{ ...task, status: 'deleted', category: 'dropped' as never }],
    new Date().toISOString(),
    [],
  )
  writeTransaction((conn) => {
    conn
      .query(
        `INSERT INTO interval
           (record_id,task_key,project,project_record_id,source,start_at,end_at,ref)
         VALUES (?,'ALP-1',?,?,'orch',?,?,'run:1')`,
      )
      .run(
        crypto.randomUUID(),
        project,
        projectRecordIdFor(project),
        new Date().toISOString(),
        new Date().toISOString(),
      )
  })
  const originalFetch = globalThis.fetch
  const asked: string[] = []
  globalThis.fetch = (async (_input, init) => {
    if (init?.method === 'DELETE') return new Response(null)
    const message = JSON.parse(String(init?.body)) as {
      id?: number
      method: string
      params?: { name?: string }
    }
    if (message.method === 'server/discover') return new Response('not found', { status: 404 })
    if (message.method === 'notifications/initialized') return new Response(null)
    if (message.method === 'tools/call') asked.push(message.params!.name!)
    const result =
      message.method === 'initialize'
        ? {
            protocolVersion: '2025-11-25',
            capabilities: { tools: {} },
            serverInfo: { name: 'fixture', version: '1' },
          }
        : message.method === 'tools/list'
          ? {
              tools: ['list-tasks-tool', 'get-task-tool'].map((name) => ({
                name,
                inputSchema: { type: 'object', properties: { team_id: {} } },
              })),
            }
          : { content: [{ type: 'text', text: '{"tasks":[],"last_page":1}' }] }
    return Response.json({ jsonrpc: '2.0', id: message.id, result })
  }) as typeof fetch
  try {
    await ingestTrackers(new Set([project]), undefined, async () => ({
      url: 'https://tracker.invalid/mcp',
      token: 'fixture',
    }))
  } finally {
    globalThis.fetch = originalFetch
  }

  expect(asked).not.toContain('get-task-tool')
})
