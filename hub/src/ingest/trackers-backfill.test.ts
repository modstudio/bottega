import { afterAll, expect, test } from 'bun:test'
import type { PGlite } from '@electric-sql/pglite'
import type { SQL } from 'bun'
import { bindTenant } from '../../../shared/record/tenant.ts'
import { createHostedRecordFixture, pgliteSql } from '../../test/hosted-record-fixture.ts'
import { resetFixtureStore } from '../../test/run-fixtures.ts'

const taskKey = 'ALP-991'

const { db, writeTransaction } = await import('../db.ts')
const { applyHostedPushChangesInTransaction } = await import('../hosted-push-changes.ts')
const { loadOutboxChange } = await import('../outbox-row.ts')
const { parseHostedPushItem } = await import('../push-contract.ts')
const { ingestTrackers, writeTrackerCache } = await import('./trackers.ts')
const fixtureCredentials = async () => ({
  url: 'https://tracker.invalid/mcp',
  token: 'fixture',
})

test('tracker backfill never queues or overwrites a local row with a missing update time', async () => {
  const originalFetch = globalThis.fetch
  const originalUrl = process.env.FIXTURE_NO_CREDENTIALS_MCP_URL
  const originalToken = process.env.FIXTURE_NO_CREDENTIALS_MCP_TOKEN
  process.env.FIXTURE_NO_CREDENTIALS_MCP_URL = 'https://tracker.invalid/mcp'
  process.env.FIXTURE_NO_CREDENTIALS_MCP_TOKEN = 'fixture'
  globalThis.fetch = (async (_input, init) => {
    if (init?.method === 'DELETE') return new Response(null)
    const message = JSON.parse(String(init?.body)) as {
      id?: number
      method: string
      params?: { arguments?: Record<string, unknown> }
    }
    if (message.method === 'server/discover') return new Response('not found', { status: 404 })
    if (message.method === 'notifications/initialized') return new Response(null)
    const result =
      message.method === 'initialize'
        ? {
            protocolVersion: '2025-11-25',
            capabilities: { tools: {} },
            serverInfo: { name: 'fixture', version: '1' },
          }
        : message.method === 'tools/list'
          ? {
              tools: [
                {
                  name: 'list-tasks-tool',
                  inputSchema: { type: 'object', properties: { team_id: {}, status: {} } },
                },
                {
                  name: 'get-task-tool',
                  inputSchema: { type: 'object', properties: { id: {} } },
                },
              ],
            }
          : {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify(
                    'status' in (message.params?.arguments ?? {})
                      ? { tasks: [], last_page: 1 }
                      : {
                          tasks: [
                            {
                              id: 'tracker-alpha-991',
                              short_id: taskKey,
                              summary: 'Stale local title',
                              status: 'completed',
                              status_category: 'done',
                            },
                          ],
                        },
                  ),
                },
              ],
            }
    return Response.json({ jsonrpc: '2.0', id: message.id, result })
  }) as typeof fetch
  resetFixtureStore()
  const userId = '01990000-0000-7000-8000-000000001290'
  const spaceId = '01990000-0000-7000-8000-000000001291'
  const taskId = '01990000-0000-7000-8000-000000001292'
  const projectId = '01990000-0000-7000-8000-000000001101'
  const database = await createHostedRecordFixture({ spaceId, userId })
  try {
    await database.exec(`RESET ROLE;
      INSERT INTO project(id,space_id,name,created_at) VALUES ('${projectId}','${spaceId}','alpha',now());
      SET ROLE record_actor;`)
    await database.transaction(async (transaction) => {
      const sql = pgliteSql(transaction as unknown as PGlite)
      sql.unsafe = (async (statement: string) =>
        (await transaction.query(statement)).rows) as SQL['unsafe']
      await bindTenant(sql, { userId, spaceId })
      return applyHostedPushChangesInTransaction(sql, { userId, spaceId }, [
        {
          table: 'hub_task',
          id: taskId,
          op: 'upsert',
          expected_revision: 0,
          row: {
            id: taskId,
            key: taskKey,
            project: 'alpha',
            project_name: 'alpha',
            projectId,
            title: 'Newer hosted title',
            status: 'review',
            status_category: 'review',
            parent_key: null,
            body: 'Newer hosted body',
            assignee: null,
            opened_at: '2026-10-01T00:00:00.000Z',
            closed_at: null,
            source: 'local',
            first_seen: '2026-10-01T00:00:00.000Z',
            last_seen: '2026-10-10T00:00:00.000Z',
            created_at: '2026-10-01T00:00:00.000Z',
            updated_at: '2026-10-10T00:00:00.000Z',
            deleted_at: null,
            next_document_number: 1,
          },
        },
      ])
    })

    writeTransaction((conn) => {
      conn
        .query(
          `INSERT INTO task
           (record_id,key,project,project_record_id,title,status,status_category,body,source,first_seen,last_seen,updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,NULL)`,
        )
        .run(
          taskId,
          taskKey,
          'alpha',
          projectId,
          'Stale local title',
          'open',
          'open',
          'Stale local body',
          'local',
          '2026-10-01T00:00:00.000Z',
          '2026-10-02T00:00:00.000Z',
        )
      conn
        .query(
          `INSERT INTO interval
           (record_id,task_key,project,project_record_id,source,start_at,end_at,ref)
           VALUES (?,?,?,?,'orch',?,?,?)`,
        )
        .run(
          '01990000-0000-7000-8000-000000001293',
          taskKey,
          'alpha',
          projectId,
          '2026-10-10T00:00:00.000Z',
          '2026-10-10T01:00:00.000Z',
          'run:991',
        )
    })

    await ingestTrackers(null, undefined, fixtureCredentials)

    const pointers = db()
      .query<{ table_name: string; row_id: string; operation: 'upsert' | 'delete' }, []>(
        `SELECT table_name,row_id,operation FROM hosted_outbox
         WHERE table_name IN ('hub_task','hub_task_status_event')`,
      )
      .all()
    const changes = pointers.map((pointer) => {
      const loaded = loadOutboxChange(db(), pointer)
      if (!loaded) throw new Error('expected queued row to load')
      const parsed = parseHostedPushItem(loaded.change)
      if ('outcome' in parsed) throw new Error(parsed.outcome.reason)
      return parsed.input
    })
    if (changes.length) {
      await database.transaction(async (transaction) => {
        const sql = pgliteSql(transaction as unknown as PGlite)
        sql.unsafe = (async (statement: string) =>
          (await transaction.query(statement)).rows) as SQL['unsafe']
        await bindTenant(sql, { userId, spaceId, spaceIds: [spaceId] })
        return applyHostedPushChangesInTransaction(sql, { userId, spaceId }, changes)
      })
    }

    expect(changes).toHaveLength(0)
    expect(
      (await database.query(`SELECT title,status,body FROM hub_task WHERE id=$1`, [taskId])).rows,
    ).toEqual([
      {
        title: 'Newer hosted title',
        status: 'review',
        body: 'Newer hosted body',
      },
    ])
  } finally {
    await database.close()
    globalThis.fetch = originalFetch
    if (originalUrl === undefined) delete process.env.FIXTURE_NO_CREDENTIALS_MCP_URL
    else process.env.FIXTURE_NO_CREDENTIALS_MCP_URL = originalUrl
    if (originalToken === undefined) delete process.env.FIXTURE_NO_CREDENTIALS_MCP_TOKEN
    else process.env.FIXTURE_NO_CREDENTIALS_MCP_TOKEN = originalToken
  }
})

test('collect retires cached out-of-scope rows before any vanished-key lookup', async () => {
  const originalFetch = globalThis.fetch
  const originalUrl = process.env.FIXTURE_NO_CREDENTIALS_MCP_URL
  const originalToken = process.env.FIXTURE_NO_CREDENTIALS_MCP_TOKEN
  process.env.FIXTURE_NO_CREDENTIALS_MCP_URL = 'https://tracker.invalid/mcp'
  process.env.FIXTURE_NO_CREDENTIALS_MCP_TOKEN = 'fixture'
  const lookedUp: string[] = []
  globalThis.fetch = (async (_input, init) => {
    if (init?.method === 'DELETE') return new Response(null)
    const message = JSON.parse(String(init?.body)) as {
      id?: number
      method: string
      params?: { name?: string; arguments?: Record<string, unknown> }
    }
    if (message.method === 'server/discover') return new Response('not found', { status: 404 })
    if (message.method === 'notifications/initialized') return new Response(null)
    let result: Record<string, unknown>
    if (message.method === 'initialize') {
      result = {
        protocolVersion: '2025-11-25',
        capabilities: { tools: {} },
        serverInfo: { name: 'fixture', version: '1' },
      }
    } else if (message.method === 'tools/list') {
      result = {
        tools: [
          {
            name: 'list-tasks-tool',
            inputSchema: { type: 'object', properties: { team_id: {}, search: {} } },
          },
          { name: 'get-task-tool', inputSchema: { type: 'object', properties: { id: {} } } },
        ],
      }
    } else {
      const args = message.params?.arguments ?? {}
      if (typeof args.id === 'string') lookedUp.push(args.id)
      if (typeof args.search === 'string') lookedUp.push(args.search)
      result = {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ tasks: [], last_page: 1 }),
          },
        ],
      }
    }
    return Response.json({ jsonrpc: '2.0', id: message.id, result })
  }) as typeof fetch
  resetFixtureStore()
  const firstSeen = '2026-11-08T12:00:00.000Z'
  try {
    writeTransaction((conn) => {
      const insert = conn.query(
        `INSERT INTO task
         (record_id,external_id,key,project,title,status,status_category,source,first_seen,last_seen,updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      )
      insert.run(
        '01990000-0000-7000-8000-000000001301',
        'tracker-ops-1',
        'OPS-1',
        'alpha',
        'Out of scope',
        'started',
        'active',
        'mcp',
        firstSeen,
        firstSeen,
        firstSeen,
      )
      insert.run(
        '01990000-0000-7000-8000-000000001302',
        'tracker-alp-1',
        'ALP-1',
        'alpha',
        'In scope done',
        'completed',
        'done',
        'mcp',
        firstSeen,
        firstSeen,
        firstSeen,
      )
    })

    const results = await ingestTrackers(null, undefined, fixtureCredentials)
    expect(results.find((result) => result.project === 'alpha')).toMatchObject({ retired: 1 })
    expect(
      db()
        .query<{ status: string; status_category: string; retired_reason: string | null }, []>(
          `SELECT status,status_category,retired_reason FROM task WHERE key='OPS-1'`,
        )
        .get(),
    ).toEqual({
      status: 'started',
      status_category: 'dropped',
      retired_reason: "out of scope: key prefix OPS is not among alpha's declared key prefixes ALP",
    })
    expect(
      db()
        .query<{ status: string; status_category: string; retired_reason: string | null }, []>(
          `SELECT status,status_category,retired_reason FROM task WHERE key='ALP-1'`,
        )
        .get(),
    ).toEqual({ status: 'completed', status_category: 'done', retired_reason: null })
    expect(lookedUp).not.toContain('OPS-1')
  } finally {
    globalThis.fetch = originalFetch
    if (originalUrl === undefined) delete process.env.FIXTURE_NO_CREDENTIALS_MCP_URL
    else process.env.FIXTURE_NO_CREDENTIALS_MCP_URL = originalUrl
    if (originalToken === undefined) delete process.env.FIXTURE_NO_CREDENTIALS_MCP_TOKEN
    else process.env.FIXTURE_NO_CREDENTIALS_MCP_TOKEN = originalToken
  }
})

test('collect resolves a child read before its parent and counts omissions', async () => {
  const originalFetch = globalThis.fetch
  const originalUrl = process.env.FIXTURE_NO_CREDENTIALS_MCP_URL
  const originalToken = process.env.FIXTURE_NO_CREDENTIALS_MCP_TOKEN
  process.env.FIXTURE_NO_CREDENTIALS_MCP_URL = 'https://tracker.invalid/mcp'
  process.env.FIXTURE_NO_CREDENTIALS_MCP_TOKEN = 'fixture'
  let pass = 0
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
        : message.method === 'tools/list'
          ? {
              tools: [
                {
                  name: 'list-tasks-tool',
                  inputSchema: { type: 'object', properties: { team_id: {}, status: {} } },
                },
              ],
            }
          : {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    tasks: [
                      ...(pass++ === 0
                        ? [
                            {
                              id: 'tracker-alpha-11',
                              short_id: 'ALP-11',
                              summary: 'Child',
                              status: 'todo',
                              parent: { short_id: 'ALP-10' },
                            },
                          ]
                        : [
                            {
                              id: 'tracker-alpha-10',
                              short_id: 'ALP-10',
                              summary: 'Parent',
                              status: 'todo',
                              parent: null,
                            },
                          ]),
                      {
                        id: 'tracker-alpha-12',
                        short_id: 'ALP-12',
                        summary: 'Unknown parent state',
                        status: 'todo',
                      },
                    ],
                    last_page: 1,
                  }),
                },
              ],
            }
    return Response.json({ jsonrpc: '2.0', id: message.id, result })
  }) as typeof fetch
  resetFixtureStore()
  try {
    writeTransaction((conn) => {
      const insert = conn.query(
        `INSERT INTO task
         (record_id,external_id,key,project,title,status,status_category,parent_key,source,first_seen,last_seen)
         VALUES (?,?,?,?,?,?,?,?, 'mcp',?,?)`,
      )
      insert.run(
        '01990000-0000-7000-8000-000000001312',
        'tracker-alpha-12',
        'ALP-12',
        'alpha',
        'Unknown parent state',
        'todo',
        'open',
        'ALP-97',
        '2026-11-18T10:00:00.000Z',
        '2026-11-18T10:00:00.000Z',
      )
    })

    const firstResults = await ingestTrackers(null, undefined, fixtureCredentials)
    expect(firstResults.find((result) => result.project === 'alpha')).toMatchObject({
      tasks: 2,
      unreportedParents: 1,
    })
    expect(
      db()
        .query<{ parent_key: string; parent_record_id: string | null }, []>(
          `SELECT parent_key,parent_record_id FROM task WHERE key='ALP-11'`,
        )
        .get(),
    ).toEqual({
      parent_key: 'ALP-10',
      parent_record_id: null,
    })

    const secondResults = await ingestTrackers(null, undefined, fixtureCredentials)
    expect(secondResults.find((result) => result.project === 'alpha')).toMatchObject({
      tasks: 2,
      unreportedParents: 1,
    })
    expect(
      db()
        .query<{ parent_key: string; parent_record_id: string }, []>(
          `SELECT parent_key,parent_record_id FROM task WHERE key='ALP-11'`,
        )
        .get(),
    ).toEqual({
      parent_key: 'ALP-10',
      parent_record_id: db()
        .query<{ record_id: string }, []>(`SELECT record_id FROM task WHERE key='ALP-10'`)
        .get()!.record_id,
    })
    expect(
      db()
        .query<{ key: string; parent_key: string | null }, []>(
          `SELECT key,parent_key FROM task WHERE key IN ('ALP-10','ALP-12') ORDER BY key`,
        )
        .all(),
    ).toEqual([
      { key: 'ALP-10', parent_key: null },
      { key: 'ALP-12', parent_key: 'ALP-97' },
    ])
  } finally {
    globalThis.fetch = originalFetch
    if (originalUrl === undefined) delete process.env.FIXTURE_NO_CREDENTIALS_MCP_URL
    else process.env.FIXTURE_NO_CREDENTIALS_MCP_URL = originalUrl
    if (originalToken === undefined) delete process.env.FIXTURE_NO_CREDENTIALS_MCP_TOKEN
    else process.env.FIXTURE_NO_CREDENTIALS_MCP_TOKEN = originalToken
  }
})

test('a reported parent change re-resolves and a reported null clears it', () => {
  resetFixtureStore()
  const at = '2026-11-18T10:00:00.000Z'
  const task = (key: string, parentKey: string | null) => ({
    externalId: `tracker-${key}`,
    key,
    project: 'alpha',
    parentKey,
    title: key,
    status: 'todo',
    category: 'open' as const,
    updatedAt: null,
    assignee: null,
  })
  writeTrackerCache([task('ALP-10', null), task('ALP-20', null)], at, [])
  writeTrackerCache([task('ALP-30', 'ALP-10')], at, [])

  const changed = writeTrackerCache([task('ALP-30', 'ALP-20')], '2026-11-18T11:00:00.000Z', [])[0]!
  expect(changed.observation.changed).toBe(true)
  expect(
    db()
      .query<{ parent_key: string; parent_record_id: string }, []>(
        `SELECT parent_key,parent_record_id FROM task WHERE key='ALP-30'`,
      )
      .get(),
  ).toEqual({
    parent_key: 'ALP-20',
    parent_record_id: db()
      .query<{ record_id: string }, []>(`SELECT record_id FROM task WHERE key='ALP-20'`)
      .get()!.record_id,
  })

  const cleared = writeTrackerCache([task('ALP-30', null)], '2026-11-18T12:00:00.000Z', [])[0]!
  expect(cleared.observation.changed).toBe(true)
  expect(
    db()
      .query<{ parent_key: string | null; parent_record_id: string | null }, []>(
        `SELECT parent_key,parent_record_id FROM task WHERE key='ALP-30'`,
      )
      .get(),
  ).toEqual({ parent_key: null, parent_record_id: null })
})

test('an ambiguous parent identity is retained and reported without linking', () => {
  resetFixtureStore()
  const at = '2026-11-18T10:00:00.000Z'
  const base = {
    project: 'alpha',
    status: 'todo',
    category: 'open' as const,
    updatedAt: null,
    assignee: null,
  }
  writeTrackerCache(
    [
      { ...base, externalId: 'tracker-parent', key: 'ALP-10', parentKey: null, title: 'Parent' },
      { ...base, externalId: 'tracker-other', key: 'ALP-99', parentKey: null, title: 'Other' },
    ],
    at,
    [],
  )
  writeTransaction((conn) =>
    conn
      .query(
        `UPDATE task_identity_claim SET key='ALP-10'
         WHERE project='alpha' AND external_id='tracker-other'`,
      )
      .run(),
  )

  const child = writeTrackerCache(
    [
      {
        ...base,
        externalId: 'tracker-child',
        key: 'ALP-11',
        parentKey: 'ALP-10',
        title: 'Child',
      },
    ],
    '2026-11-18T11:00:00.000Z',
    [],
  )[0]!
  expect(child.observation.ambiguousParentKeys).toEqual(['ALP-10'])
  expect(
    db()
      .query<{ parent_key: string; parent_record_id: string | null }, []>(
        `SELECT parent_key,parent_record_id FROM task WHERE key='ALP-11'`,
      )
      .get(),
  ).toEqual({ parent_key: 'ALP-10', parent_record_id: null })
})

// restore the store this file bound or queued into, so the next file starts clean
afterAll(resetFixtureStore)
