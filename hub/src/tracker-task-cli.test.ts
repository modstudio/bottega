import { afterAll, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import type { TrackerSource, TrackerTask } from '../../shared/trackers.ts'
import { declareFixtureProjectSpace } from '../test/fixture-project-space.ts'
import { resetFixtureStore } from '../test/run-fixtures.ts'
import { acquireLease, leaseHolder, releaseLease, withLease } from './collect.ts'
import { db, writeTransaction } from './db.ts'
import { observeTrackerTask, writeTrackerCache } from './ingest/trackers.ts'
import { projects, type RegisteredProject } from './projects.ts'
import { showTask } from './task.ts'
import { hostedTaskRow } from './task-hosted-record.ts'
import { createTrackerOwnedTask, refreshTrackerTask } from './tracker-task-cli.ts'

const SHAPED = '## Objective\n\nWhat.\n\n## Acceptance criteria\n\n- [ ] Done.'

const project = {
  name: 'fixture',
  path: '/fixture',
  repository: true,
  settings: {
    keyPrefixes: ['FIX'],
    tracker: { protocol: 'workspace-mcp', envPrefix: 'FIXTURE' },
  },
} as RegisteredProject

declareFixtureProjectSpace('fixture', 'fixture-space')

const task: TrackerTask = {
  externalId: 'task-1',
  key: 'FIX-1',
  project: 'fixture',
  parentKey: null,
  title: 'Fresh task',
  status: 'In Progress',
  category: 'active',
  updatedAt: null,
  assignee: null,
}

const source = (lookup: TrackerSource['lookup']): TrackerSource => ({
  project: 'fixture',
  supportsUpdatedSince: false,
  fetch: async () => ({ tasks: [], complete: true, deletedKeys: [] }),
  lookup,
})

const shown = {
  task: { key: 'FIX-1' },
  comments: [],
  documents: [],
} as unknown as Awaited<ReturnType<typeof import('./task.ts')['showTask']>>

const dependencies = (lookup: TrackerSource['lookup']) => ({
  registeredProjects: () => [project],
  sourceFor: () => source(lookup),
  readCredentials: async () => ({ url: 'https://tracker.invalid/mcp', token: 'secret-value' }),
  connect: async () => ({
    callTool: async () => ({}),
    close: async () => {},
  }),
  lease: async <T>(_holder: string, fn: (guard: { assertHeld(): void }) => Promise<T>) => ({
    ran: true as const,
    value: await fn({ assertHeld() {} }),
  }),
  readBack: async () => shown,
})

describe('fresh tracker task read', () => {
  beforeEach(resetFixtureStore)

  test('creates through injected config-store credentials without an envPrefix', async () => {
    const trackerProject = projects().find((candidate) => candidate.name === 'alpha')!
    const originalTracker = trackerProject.settings.tracker
    trackerProject.settings.tracker = {
      protocol: 'array-mcp',
      actions: { create: 'fixture_create' },
      openStatuses: ['Todo'],
      states: { Todo: 'open' },
      writeStates: { open: 'Todo' },
    }
    const credentialReads: string[] = []
    const connections: Array<{ url: string; token: string }> = []

    try {
      expect(trackerProject.settings.tracker.envPrefix).toBeUndefined()
      const created = await createTrackerOwnedTask(
        { body: SHAPED, project: 'alpha', title: 'Created without an environment prefix' },
        {
          readCredentials: async (name) => {
            credentialReads.push(name)
            return { url: 'https://tracker.example.test/mcp', token: 'fixture-token' }
          },
          connect: async (url, token) => {
            connections.push({ url, token })
            return {
              listTools: async () => [
                {
                  name: 'fixture_create',
                  inputSchema: {
                    type: 'object',
                    properties: { title: {}, description: {}, status: {} },
                  },
                },
              ],
              callTool: async () => ({ key: 'ALP-1' }),
              close: async () => {},
            }
          },
        },
      )
      expect(created).toBe('ALP-1')
      expect(credentialReads).toEqual(['alpha'])
      expect(connections).toEqual([
        { url: 'https://tracker.example.test/mcp', token: 'fixture-token' },
      ])
    } finally {
      trackerProject.settings.tracker = originalTracker
    }
  })

  test('upserts a task returned by the registered source lookup', async () => {
    const observed: TrackerTask[] = []
    const result = await refreshTrackerTask('FIX-1', undefined, {
      ...dependencies(async () => task),
      observe: async (value) => {
        observed.push(value)
        return {
          at: '2026-10-05T00:00:00.000Z',
          taskRecordId: null,
          taskKey: value.key,
          event: null,
        }
      },
    })
    expect(observed).toEqual([task])
    expect(result).toEqual({
      trackerRead: true,
      trackerUpdatedAt: null,
      commentsVerifiable: false,
      commentIds: [],
      shown,
    })
  })

  test('hosted fresh read sends the observed task before its first record read-back', async () => {
    const hostedProject = {
      ...project,
      record_id: '01990000-0000-7000-8000-000000002580',
    } as RegisteredProject
    let hostedRow: Record<string, unknown> | null = null
    const hosted = {
      baseUrl: 'https://hub.example.test',
      token: 'test',
      fetch: async (input: string, init?: RequestInit) => {
        const url = new URL(input)
        if (url.pathname === '/v1/changes') {
          const changes = JSON.parse(String(init?.body)) as Array<{
            id: string
            row?: Record<string, unknown>
          }>
          hostedRow = changes[0]!.row ?? null
          return Response.json(changes.map(({ id }) => ({ id, status: 'applied' })))
        }
        if (url.pathname.startsWith('/v1/tasks/')) {
          if (!hostedRow) return Response.json({ error: 'missing' }, { status: 404 })
          return Response.json({
            task: { ...hostedRow, revision: 1 },
            comments: [],
            documents: [],
          })
        }
        return Response.json({ error: 'unexpected fixture route' }, { status: 500 })
      },
    }
    const result = await refreshTrackerTask('FIX-1', undefined, {
      ...dependencies(async () => task),
      registeredProjects: () => [hostedProject],
      observe: (task, at, prefixes) => observeTrackerTask(task, at, prefixes, hosted),
      readBack: async () => {
        if (!hostedRow) throw new Error('the first read-back ran before the hosted write')
        return { task: hostedTaskRow(hostedRow as never), comments: [], documents: [] }
      },
    })

    expect(result.shown?.task).toMatchObject({ key: 'FIX-1', title: 'Fresh task' })
    expect(db().query('SELECT 1 FROM hosted_outbox').all()).toHaveLength(0)
  })

  test('a failed hosted observation leaves local unchanged so the next observe resends it', async () => {
    const open = { ...task, status: 'Open', category: 'open' as const }
    await observeTrackerTask(open, '2026-10-05T00:00:00.000Z', [], { baseUrl: '' })
    writeTransaction((conn) => conn.query('DELETE FROM hosted_outbox').run())

    const unavailable = new Error('record unavailable')
    const failing = {
      baseUrl: 'https://hub.example.test',
      token: 'test',
      fetch: async () => {
        throw unavailable
      },
    }
    const changed = { ...task, status: 'In Progress', category: 'active' as const }
    await expect(
      observeTrackerTask(changed, '2026-10-05T00:01:00.000Z', [], failing),
    ).rejects.toThrow('record unavailable')
    expect(db().query(`SELECT status_category FROM task WHERE key='FIX-1'`).get()).toEqual({
      status_category: 'open',
    })
    expect(db().query('SELECT 1 FROM task_status_event').all()).toHaveLength(0)
    expect(db().query('SELECT 1 FROM hosted_outbox').all()).toHaveLength(0)

    const sent: Array<{ table: string }> = []
    const working = {
      ...failing,
      fetch: async (_input: string, init?: RequestInit) => {
        const changes = JSON.parse(String(init?.body)) as Array<{ id: string; table: string }>
        sent.push(...changes)
        return Response.json(changes.map(({ id }) => ({ id, status: 'applied' })))
      },
    }
    const retried = await observeTrackerTask(changed, '2026-10-05T00:02:00.000Z', [], working)
    expect(retried.event).not.toBeNull()
    expect(sent.map(({ table }) => table)).toEqual(['hub_task', 'hub_task_status_event'])
  })

  test('a crash after send retries the same ids and converges without a duplicate event', async () => {
    const open = { ...task, status: 'Open', category: 'open' as const }
    await observeTrackerTask(open, '2026-10-05T00:00:00.000Z', [], { baseUrl: '' })
    writeTransaction((conn) => conn.query('DELETE FROM hosted_outbox').run())
    const seen = new Set<string>()
    const requests: string[][] = []
    const fetch = async (_input: string, init?: RequestInit) => {
      const changes = JSON.parse(String(init?.body)) as Array<{ id: string }>
      requests.push(changes.map(({ id }) => id))
      const outcomes = changes.map(({ id }) => ({
        id,
        status: seen.has(id) ? ('duplicate' as const) : ('applied' as const),
      }))
      for (const { id } of changes) seen.add(id)
      return Response.json(outcomes)
    }
    const active = { ...task, status: 'In Progress', category: 'active' as const }
    await expect(
      observeTrackerTask(active, '2026-10-05T00:01:00.000Z', [], {
        baseUrl: 'https://hub.example.test',
        token: 'test',
        fetch,
        afterTrackerSend: () => {
          throw new Error('simulated crash')
        },
      }),
    ).rejects.toThrow('simulated crash')
    expect(db().query(`SELECT status_category FROM task WHERE key='FIX-1'`).get()).toEqual({
      status_category: 'open',
    })

    await observeTrackerTask(active, '2026-10-05T00:01:00.000Z', [], {
      baseUrl: 'https://hub.example.test',
      token: 'test',
      fetch,
    })
    expect(requests.slice(0, 2)).toEqual(requests.slice(2, 4))
    expect(seen).toHaveLength(2)
    expect(db().query('SELECT 1 FROM task_status_event').all()).toHaveLength(1)
    expect(db().query(`SELECT status_category FROM task WHERE key='FIX-1'`).get()).toEqual({
      status_category: 'active',
    })
  })

  test("reports the tracker task's own update time", async () => {
    const trackerUpdatedAt = '2026-10-05T00:00:00.000Z'
    const result = await refreshTrackerTask('FIX-1', undefined, {
      ...dependencies(async () => ({ ...task, updatedAt: trackerUpdatedAt })),
    })

    expect(result.trackerUpdatedAt).toBe(trackerUpdatedAt)
  })

  test('writes only parseable JSON to stdout when a fresh task read holds the lease', async () => {
    const stdout: string[] = []
    const log = spyOn(console, 'log').mockImplementation((message) => stdout.push(String(message)))
    const error = spyOn(console, 'error').mockImplementation(() => {})
    try {
      const result = await refreshTrackerTask('FIX-1', undefined, {
        ...dependencies(async () => task),
        lease: withLease,
      })
      console.log(JSON.stringify(result.shown))

      expect(JSON.parse(stdout.join('\n'))).toEqual(shown)
    } finally {
      log.mockRestore()
      error.mockRestore()
    }
  })

  test('reports the tracker comment ids its task read carries', async () => {
    const commentIds = ['01a16517-2274-71fc-998f-2be4a598791b']
    const result = await refreshTrackerTask('FIX-1', undefined, {
      ...dependencies(async () => task),
      sourceFor: () => ({ ...source(async () => task), readCommentIds: async () => commentIds }),
    })
    expect(result).toEqual({
      trackerRead: true,
      trackerUpdatedAt: null,
      commentsVerifiable: true,
      commentIds,
      shown,
    })
  })

  test('a task read that carries no comments stays unverifiable', async () => {
    const result = await refreshTrackerTask('FIX-1', undefined, {
      ...dependencies(async () => task),
      sourceFor: () => ({ ...source(async () => task), readCommentIds: async () => null }),
    })
    expect(result).toEqual({
      trackerRead: true,
      trackerUpdatedAt: null,
      commentsVerifiable: false,
      commentIds: [],
      shown,
    })
  })

  test('refuses when the source lookup does not find the task', async () => {
    await expect(
      refreshTrackerTask(
        'FIX-404',
        undefined,
        dependencies(async () => null),
      ),
    ).rejects.toThrow(
      "task FIX-404 was not found in project fixture's tracker by its single-task lookup",
    )
  })

  test('refuses when the tracker cannot be reached', async () => {
    await expect(
      refreshTrackerTask('FIX-1', undefined, {
        ...dependencies(async () => task),
        connect: async () => {
          throw new Error('tracker unavailable')
        },
      }),
    ).rejects.toThrow('tracker unavailable')
  })

  test('redacts a tracker close failure', async () => {
    await expect(
      refreshTrackerTask('FIX-1', undefined, {
        ...dependencies(async () => task),
        connect: async () => ({
          callTool: async () => ({}),
          close: async () => {
            throw new Error('close failed with Authorization: Bearer secret-value')
          },
        }),
      }),
    ).rejects.toThrow('[redacted]')
  })

  test.each([
    ['an HTTP body', 'HTTP 500: {"token":"secret-value","body":"private"}'],
    ['a tool error', 'task_get returned an error: {"authorization":"Bearer secret-value"}'],
    ['JSON-RPC error data', 'task_get: {"code":-1,"data":{"secret":"secret-value"}}'],
  ])('redacts the token and %s from tracker failures', async (_kind, message) => {
    await expect(
      refreshTrackerTask('FIX-1', undefined, {
        ...dependencies(async () => {
          throw new Error(message)
        }),
        readCredentials: async () => ({
          url: 'https://tracker.invalid/mcp',
          token: 'secret-value',
        }),
      }),
    ).rejects.toThrow('[redacted]')
    try {
      await refreshTrackerTask('FIX-1', undefined, {
        ...dependencies(async () => {
          throw new Error(message)
        }),
      })
    } catch (error) {
      expect(String(error)).not.toContain('secret-value')
      expect(String(error)).not.toContain('private')
      expect(String(error)).not.toContain('authorization')
      expect(String(error)).not.toContain('data')
    }
  })

  test('a held collect lease refuses the fresh read without starting its lookup', async () => {
    expect(acquireLease('collect:fixture')).toBeTrue()
    let lookedUp = false
    try {
      await expect(
        refreshTrackerTask('FIX-1', undefined, {
          ...dependencies(async () => {
            lookedUp = true
            return task
          }),
          lease: withLease,
          leaseWaitMs: 0,
        }),
      ).rejects.toThrow('fresh task read was not performed; holder: collect:fixture for ')
      expect(lookedUp).toBeFalse()
    } finally {
      releaseLease('collect:fixture')
    }
  })

  test("a collect cannot overlap a fresh read's lease", async () => {
    let releaseLookup!: () => void
    const lookupCanFinish = new Promise<void>((resolve) => {
      releaseLookup = resolve
    })
    let lookupStarted!: () => void
    const started = new Promise<void>((resolve) => {
      lookupStarted = resolve
    })
    const fresh = refreshTrackerTask('FIX-1', undefined, {
      ...dependencies(async () => {
        lookupStarted()
        await lookupCanFinish
        return task
      }),
      lease: withLease,
      observe: async (value) => ({
        at: '2026-10-05T00:00:00.000Z',
        taskRecordId: null,
        taskKey: value.key,
        event: null,
      }),
    })
    await started

    const collect = await withLease('collect:fixture', async () => {}, 0)
    expect(collect.ran).toBeFalse()
    if (!collect.ran) expect(collect.heldBy).toStartWith('fresh-task:FIX-1:')
    releaseLookup()
    await fresh
  })

  test('a fresh read whose lease is taken refuses without writing afterward', async () => {
    let releaseLookup!: () => void
    const lookupCanFinish = new Promise<void>((resolve) => (releaseLookup = resolve))
    let lookupStarted!: () => void
    const started = new Promise<void>((resolve) => (lookupStarted = resolve))
    const fresh = refreshTrackerTask('FIX-1', undefined, {
      ...dependencies(async () => {
        lookupStarted()
        await lookupCanFinish
        return task
      }),
      lease: withLease,
      readBack: showTask,
    })
    await started
    const freshHolder = leaseHolder()!
    releaseLease(freshHolder)
    expect(acquireLease('takeover')).toBeTrue()
    releaseLookup()
    await expect(fresh).rejects.toThrow('fresh task read was not performed; holder: takeover for ')
    expect(db().query(`SELECT 1 FROM task WHERE key='FIX-1'`).get()).toBeNull()
    releaseLease('takeover')
  })

  test('records one first-observed category change and the following collect records none', async () => {
    expect(
      (await observeTrackerTask({ ...task, status: 'Open', category: 'open' }, undefined, []))
        .event,
    ).toBeNull()

    await refreshTrackerTask('FIX-1', undefined, {
      ...dependencies(async () => task),
      lease: withLease,
      observe: observeTrackerTask,
      readBack: showTask,
    })
    expect(
      db().query<{ count: number }, []>('SELECT count(*) count FROM task_status_event').get()
        ?.count,
    ).toBe(1)
    expect(
      db()
        .query<{ count: number }, []>(
          `SELECT count(*) count FROM hosted_outbox WHERE table_name='hub_task_status_event'`,
        )
        .get()?.count,
    ).toBe(1)
    expect(
      db()
        .query<{ count: number }, []>(
          `SELECT count(*) count FROM hosted_outbox WHERE table_name='hub_task'`,
        )
        .get()?.count,
    ).toBe(1)
    expect(
      writeTrackerCache([task], '2026-10-05T00:00:00.000Z', []).filter(
        ({ observation }) => observation.event,
      ),
    ).toHaveLength(0)
    expect(
      db().query<{ count: number }, []>('SELECT count(*) count FROM task_status_event').get()
        ?.count,
    ).toBe(1)
  })

  test('an unchanged fresh task leaves no queued status event', async () => {
    await observeTrackerTask(task, undefined, [])

    await refreshTrackerTask('FIX-1', undefined, {
      ...dependencies(async () => task),
      lease: withLease,
      observe: observeTrackerTask,
      readBack: showTask,
    })

    expect(
      db()
        .query<{ count: number }, []>(
          `SELECT count(*) count FROM hosted_outbox WHERE table_name='hub_task_status_event'`,
        )
        .get()?.count,
    ).toBe(0)
  })

  test('an unchanged fresh task records no category event', async () => {
    expect((await observeTrackerTask(task, undefined, [])).event).toBeNull()

    await refreshTrackerTask('FIX-1', undefined, {
      ...dependencies(async () => task),
      lease: withLease,
      observe: observeTrackerTask,
      readBack: showTask,
    })
    expect(
      db().query<{ count: number }, []>('SELECT count(*) count FROM task_status_event').get()
        ?.count,
    ).toBe(0)
  })
})

// restore the store this file bound or queued into, so the next file starts clean
afterAll(resetFixtureStore)
