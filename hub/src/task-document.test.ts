import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../shared/brand.ts'
import { declareFixtureProjectSpace } from '../test/fixture-project-space.ts'
import { resetFixtureStore } from '../test/run-fixtures.ts'
import { db, writeTransaction } from './db.ts'
import { installRefusalPass } from './refusal-pass-port.ts'
import { createTask, setTask, setTaskBody } from './task.ts'
import { UNATTRIBUTED } from './task-attribution.ts'
import { taskBodyVersion } from './task-detail.ts'
import {
  createTaskDocument,
  deleteTaskDocument,
  getTaskDocument,
  listTaskDocuments,
  updateTaskDocument,
} from './task-document.ts'

const SHAPED = '## Objective\n\nWhat.\n\n## Acceptance criteria\n\n- [ ] Done.'

declareFixtureProjectSpace('workshop', 'workshop')

const seed = (key: string, project: string) => {
  const stamp = new Date().toISOString()
  const recordId = Bun.randomUUIDv7()
  writeTransaction((conn) =>
    conn
      .query(
        `INSERT INTO task
        (record_id,key,project,title,status,status_category,source,first_seen,last_seen)
        VALUES (?, ?, ?, 'seed', 'open', 'open', 'local', ?, ?)`,
      )
      .run(recordId, key, project, stamp, stamp),
  )
  return recordId
}

const hostedTaskId = '01990000-0000-7000-8000-000000252701'
const hostedDocumentId = '01990000-0000-7000-8000-000000252702'
const hostedStamp = '2026-11-01T00:00:00.000Z'
const hostedTask = {
  id: hostedTaskId,
  key: 'LOC-2527',
  project: 'workshop',
  project_name: 'workshop',
  title: 'record task',
  status: 'open',
  status_category: 'open',
  parent_key: null,
  body: null,
  assignee: null,
  opened_at: hostedStamp,
  closed_at: null,
  source: 'local',
  first_seen: hostedStamp,
  last_seen: hostedStamp,
  created_at: hostedStamp,
  updated_at: hostedStamp,
  deleted_at: null,
  next_document_number: 2,
}
const hostedDocument = {
  id: hostedDocumentId,
  number: 1,
  task_key: hostedTask.key,
  task_id: hostedTaskId,
  project_name: 'workshop',
  role: 'handoff',
  title: 'Plan',
  body: 'record body',
  version: 'v-record',
  created_at: hostedStamp,
  updated_at: hostedStamp,
  deleted_at: null,
}

function recordOnlyDocumentStub() {
  const requests: { method: string; path: string; body?: unknown }[] = []
  const fetch = async (input: string | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname
    const method = init?.method ?? 'GET'
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    requests.push({ method, path, ...(body === undefined ? {} : { body }) })
    if (path === `/v1/tasks/${hostedTask.key}`)
      return Response.json({ task: hostedTask, comments: [], documents: [hostedDocument] })
    if (path === '/v1/changes') {
      const changes = body as { id: string; expected_revision?: string }[]
      return Response.json(
        changes.map(({ id, expected_revision }) =>
          expected_revision !== undefined && expected_revision !== hostedDocument.version
            ? {
                id,
                status: 'rejected',
                reason: `revision conflict: expected ${expected_revision}, current ${hostedDocument.version}`,
              }
            : { id, status: 'applied' },
        ),
      )
    }
    return new Response('{"error":"not found"}', { status: 404 })
  }
  return {
    requests,
    hosted: { baseUrl: 'https://hub.example.test', token: 'test', fetch },
  }
}

const documentOutboxRows = () =>
  db()
    .query(`SELECT table_name,operation FROM hosted_outbox WHERE table_name='hub_task_document'`)
    .all()

const mirroredDocumentRows = () =>
  db().query(`SELECT record_id FROM task_document WHERE record_id=?`).all(hostedDocumentId)

describe('task documents', () => {
  const previousHostedUrl = process.env.BOTTEGA_HOSTED_URL

  beforeAll(() => {
    delete process.env.BOTTEGA_HOSTED_URL
  })
  beforeEach(resetFixtureStore)
  afterAll(() => {
    if (previousHostedUrl === undefined) delete process.env.BOTTEGA_HOSTED_URL
    else process.env.BOTTEGA_HOSTED_URL = previousHostedUrl
  })

  test('creates, updates with versioning, and deletes a local document', async () => {
    const task = await createTask({
      body: SHAPED,
      project: 'beta',
      title: 'Document service lifecycle',
    })
    const document = await createTaskDocument(
      { task: task.key, title: 'Plan', body: 'first body', role: 'plan' },
      {},
    )
    expect(document.body).toBe('first body')

    const updated = await updateTaskDocument(document.id, {
      body: 'second body',
      expectedVersion: document.version,
    })
    expect(updated.body).toBe('second body')
    expect(updated.version).not.toBe(document.version)
    await expect(
      updateTaskDocument(document.id, {
        body: 'stale',
        expectedVersion: document.version,
      }),
    ).rejects.toThrow(`${document.label} changed since version ${document.version}`)

    await deleteTaskDocument(document.id)
    await expect(getTaskDocument(document.id)).rejects.toThrow(`no task document ${document.id}`)
  })

  test('never reuses document numbers after deletion', async () => {
    const task = await createTask({
      body: SHAPED,
      project: 'beta',
      title: 'Stable document numbers',
    })
    const create = (title: string, role: string) =>
      createTaskDocument({ task: task.key, title, role }, {})
    const first = await create('Requirements', 'requirements')
    const second = await create('Plan', 'plan')
    const third = await create('Research', 'research')
    await deleteTaskDocument(second.id)
    const fourth = await create('Plan', 'plan')

    expect([first.number, third.number, fourth.number]).toEqual([1, 3, 4])
    expect([first.label, third.label, fourth.label]).toEqual([
      `${task.key}/1`,
      `${task.key}/3`,
      `${task.key}/4`,
    ])
  })

  test('allocates from a stored counter above every live document number', async () => {
    const taskRecordId = seed('BET-1214', 'beta')
    writeTransaction((conn) =>
      conn.query(`UPDATE task SET next_document_number=9 WHERE record_id=?`).run(taskRecordId),
    )

    const document = await createTaskDocument(
      { task: 'BET-1214', title: 'Plan', role: 'plan' },
      { recordId: taskRecordId },
    )
    expect(document.number).toBe(9)
  })

  test('local role writes refuse another holder without changing either row', async () => {
    const task = await createTask({ body: SHAPED, project: 'beta', title: 'One role holder' })
    const holder = await createTaskDocument(
      { task: task.key, title: 'Current handoff', role: 'handoff' },
      {},
    )
    const refusal = `role 'handoff' on task ${task.key} is held by ${holder.label} "Current handoff"; edit that document with \`${PLATFORM_SLUG} task doc set ${holder.label} --body-file <path> --version ${holder.version}\`, or give it another role with \`${PLATFORM_SLUG} task doc set ${holder.label} --role <requirements|plan|research|acceptance|sketch> --title <type> --version ${holder.version}\` and retry`

    const createError = await createTaskDocument(
      { task: task.key, title: 'Duplicate handoff', role: 'handoff' },
      {},
    ).catch((error: unknown) => error)
    expect((createError as Error).message).toBe(refusal)

    const other = await createTaskDocument({ task: task.key, title: 'Plan', role: 'plan' }, {})
    expect(other.number).toBe(2)
    const updateError = await updateTaskDocument(other.id, {
      role: 'handoff',
      expectedVersion: other.version,
    }).catch((error: unknown) => error)
    expect((updateError as Error).message).toBe(refusal)
    expect(await getTaskDocument(other.id)).toEqual(other)

    const kept = await updateTaskDocument(holder.id, {
      role: 'handoff',
      expectedVersion: holder.version,
    })
    expect(kept.role).toBe('handoff')
    await expect(
      updateTaskDocument(holder.id, { role: null, expectedVersion: kept.version }),
    ).rejects.toThrow('task.document-type')
    expect((await getTaskDocument(holder.id)).role).toBe('handoff')
  })

  test('a write is judged on what it changes, and a create needs a type', async () => {
    const task = await createTask({ body: SHAPED, project: 'beta', title: 'Judged documents' })
    await expect(createTaskDocument({ task: task.key, title: 'Untyped' }, {})).rejects.toThrow(
      'task.document-type',
    )
    await expect(
      createTaskDocument({ task: task.key, title: 'Plan', role: 'plan', body: '## Status' }, {}),
    ).rejects.toThrow('task.document-shape')
    expect(await listTaskDocuments(task.key)).toEqual([])

    const plan = await createTaskDocument({ task: task.key, title: 'Plan', role: 'plan' }, {})
    const legacyBody = '## Status\n\nold'
    writeTransaction((conn) =>
      conn
        .query(`UPDATE task_document SET role=NULL, body=? WHERE record_id=?`)
        .run(legacyBody, plan.id),
    )
    const expectedVersion = plan.version
    const renamed = await updateTaskDocument(plan.id, {
      title: 'Renamed',
      body: legacyBody,
      expectedVersion,
    })
    expect(renamed.title).toBe('Renamed')
    await expect(
      updateTaskDocument(plan.id, {
        body: `${legacyBody} and new`,
        expectedVersion: renamed.version,
      }),
    ).rejects.toThrow('task.document-shape')
  })

  test('hosted set resolves a record-only label and returns the changed document', async () => {
    const stub = recordOnlyDocumentStub()
    const updated = await updateTaskDocument(
      'LOC-2527/1',
      { body: 'after', expectedVersion: hostedDocument.version },
      { hosted: stub.hosted },
    )

    expect(updated.body).toBe('after')
    expect(updated.version).not.toBe(hostedDocument.version)
    expect(stub.requests.map(({ method, path }) => `${method} ${path}`)).toEqual([
      'GET /v1/tasks/LOC-2527',
      'POST /v1/changes',
    ])
    expect(mirroredDocumentRows()).toEqual([])
    expect(documentOutboxRows()).toEqual([])
  })

  test('hosted --no-role clears a record-only document role', async () => {
    const stub = recordOnlyDocumentStub()
    const clear = () =>
      updateTaskDocument(
        'LOC-2527/1',
        { role: null, expectedVersion: hostedDocument.version },
        { hosted: stub.hosted },
      )
    await expect(clear()).rejects.toThrow('task.document-type')
    installRefusalPass({
      pass: (code) => code === 'task.document-type',
      remedy: () => ({ kind: 'edit', text: 'pass it' }),
    })
    const updated = await clear().finally(() => installRefusalPass(null))

    expect(updated.role).toBeNull()
    expect(stub.requests.at(-1)?.body).toEqual([
      expect.objectContaining({
        fields: ['role', 'version'],
        expected_revision: hostedDocument.version,
      }),
    ])
    expect(mirroredDocumentRows()).toEqual([])
  })

  test('hosted set reports a stale record-only document version', async () => {
    const stub = recordOnlyDocumentStub()
    await expect(
      updateTaskDocument(
        'LOC-2527/1',
        { body: 'after', expectedVersion: 'v-old' },
        { hosted: stub.hosted },
      ),
    ).rejects.toThrow('revision conflict: expected v-old, current v-record')
    expect(stub.requests.map(({ method, path }) => `${method} ${path}`)).toEqual([
      'GET /v1/tasks/LOC-2527',
      'POST /v1/changes',
    ])
    expect(documentOutboxRows()).toEqual([])
  })

  test('hosted delete sends the record version and never queues', async () => {
    const stub = recordOnlyDocumentStub()
    const removed = await deleteTaskDocument('LOC-2527/1', { hosted: stub.hosted })

    expect(removed.body).toBe(hostedDocument.body)
    expect(stub.requests.at(-1)?.body).toEqual([
      expect.objectContaining({
        table: 'hub_task_document',
        id: hostedDocumentId,
        op: 'delete',
        expected_revision: hostedDocument.version,
      }),
    ])
    expect(mirroredDocumentRows()).toEqual([])
    expect(documentOutboxRows()).toEqual([])
  })

  test('hosted delete removes an existing mirror after the record accepts it', async () => {
    const taskRecordId = seed(hostedTask.key, hostedTask.project)
    writeTransaction((conn) =>
      conn
        .query(
          `INSERT INTO task_document
            (record_id,task_key,task_record_id,number,role,title,body,version,created_at,updated_at)
           VALUES (?,?,?,1,NULL,'Plan','record body','v-record',?,?)`,
        )
        .run(hostedDocumentId, hostedTask.key, taskRecordId, hostedStamp, hostedStamp),
    )
    const stub = recordOnlyDocumentStub()

    await deleteTaskDocument('LOC-2527/1', { hosted: stub.hosted })

    expect(mirroredDocumentRows()).toEqual([])
    expect(documentOutboxRows()).toEqual([])
  })

  test('hosted delete leaves a local mirror untouched when the record is unreachable', async () => {
    const taskRecordId = seed(hostedTask.key, hostedTask.project)
    writeTransaction((conn) =>
      conn
        .query(
          `INSERT INTO task_document
            (record_id,task_key,task_record_id,number,role,title,body,version,created_at,updated_at)
           VALUES (?,?,?,1,NULL,'Plan','record body','v-record',?,?)`,
        )
        .run(hostedDocumentId, hostedTask.key, taskRecordId, hostedStamp, hostedStamp),
    )

    await expect(
      deleteTaskDocument('LOC-2527/1', {
        hosted: {
          baseUrl: 'https://hub.example.test',
          token: 'test',
          fetch: async () => {
            throw new Error('hosted hub unavailable')
          },
        },
      }),
    ).rejects.toThrow('hosted hub unavailable')
    expect(mirroredDocumentRows()).toHaveLength(1)
    expect(documentOutboxRows()).toEqual([])
  })

  test('hosted show and list return a record-only document', async () => {
    const stub = recordOnlyDocumentStub()
    const shown = await getTaskDocument('LOC-2527/1', {}, stub.hosted)
    const listed = await listTaskDocuments(hostedTask.key, {}, stub.hosted)

    expect(shown).toMatchObject({ id: hostedDocumentId, body: 'record body', version: 'v-record' })
    expect(listed).toEqual([expect.objectContaining({ id: hostedDocumentId, number: 1 })])
    expect(stub.requests.map(({ method, path }) => `${method} ${path}`)).toEqual([
      'GET /v1/tasks/LOC-2527',
      'GET /v1/tasks/LOC-2527',
    ])
    expect(mirroredDocumentRows()).toEqual([])
  })

  test('hosted UUID resolution refuses when this machine has no mirror row', async () => {
    const stub = recordOnlyDocumentStub()
    await expect(getTaskDocument(hostedDocumentId, {}, stub.hosted)).rejects.toThrow(
      `use the label <KEY>/<n>; this machine has not pulled document ${hostedDocumentId}`,
    )
    expect(stub.requests).toEqual([])
  })

  test('a hosted document update is applied to the local mirror after the send succeeds', async () => {
    const taskKey = 'SHOP-2560'
    const taskRecordId = seed(taskKey, 'workshop')
    const documentId = Bun.randomUUIDv7()
    const createdAt = '2026-01-01T00:00:00.000Z'
    writeTransaction((conn) =>
      conn
        .query(
          `INSERT INTO task_document
            (record_id,task_key,task_record_id,number,role,title,body,version,created_at,updated_at)
           VALUES (?, ?, ?, 1, NULL, 'Plan', 'before', 'version-before', ?, ?)`,
        )
        .run(documentId, taskKey, taskRecordId, createdAt, createdAt),
    )
    const document = await getTaskDocument(documentId)
    const fetch = async (_input: string, init?: RequestInit) => {
      if (!init?.body)
        return Response.json({
          task: { ...hostedTask, id: taskRecordId, key: taskKey },
          comments: [],
          documents: [
            {
              ...hostedDocument,
              id: documentId,
              task_key: taskKey,
              task_id: taskRecordId,
              body: document.body,
              version: document.version,
            },
          ],
        })
      const changes = JSON.parse(String(init?.body)) as Array<{ id: string }>
      return Response.json(changes.map(({ id }) => ({ id, status: 'applied' })))
    }

    const updated = await updateTaskDocument(
      documentId,
      { body: 'after', expectedVersion: document.version },
      {
        hosted: {
          baseUrl: 'https://hub.example.test',
          token: 'test',
          fetch,
        },
      },
    )
    const mirrored = await getTaskDocument(documentId)

    expect(mirrored.body).toBe('after')
    expect(mirrored.version).toBe(updated.version)
    expect(mirrored.version).not.toBe(document.version)
    expect(Date.parse(mirrored.updated_at)).toBeGreaterThan(Date.parse(mirrored.created_at))
  })

  test('a hosted title-only update mints a new version in the mirror', async () => {
    const taskKey = 'SHOP-2561'
    const taskRecordId = seed(taskKey, 'workshop')
    const documentId = Bun.randomUUIDv7()
    const createdAt = '2026-01-01T00:00:00.000Z'
    writeTransaction((conn) =>
      conn
        .query(
          `INSERT INTO task_document
            (record_id,task_key,task_record_id,number,role,title,body,version,created_at,updated_at)
           VALUES (?, ?, ?, 1, NULL, 'Plan', 'body', 'version-before', ?, ?)`,
        )
        .run(documentId, taskKey, taskRecordId, createdAt, createdAt),
    )
    const document = await getTaskDocument(documentId)
    const fetch = async (_input: string, init?: RequestInit) => {
      if (!init?.body)
        return Response.json({
          task: { ...hostedTask, id: taskRecordId, key: taskKey },
          comments: [],
          documents: [
            {
              ...hostedDocument,
              id: documentId,
              task_key: taskKey,
              task_id: taskRecordId,
              body: document.body,
              version: document.version,
            },
          ],
        })
      const changes = JSON.parse(String(init?.body)) as Array<{ id: string }>
      return Response.json(changes.map(({ id }) => ({ id, status: 'applied' })))
    }

    const updated = await updateTaskDocument(
      documentId,
      { title: 'Renamed', expectedVersion: document.version },
      {
        hosted: {
          baseUrl: 'https://hub.example.test',
          token: 'test',
          fetch,
        },
      },
    )

    expect(updated.title).toBe('Renamed')
    expect((await getTaskDocument(documentId)).version).toBe(updated.version)
    expect(updated.version).not.toBe(document.version)
  })

  test('document creation still needs the hosted record while offline', async () => {
    const id = seed('GAM-71', 'gamma')
    await expect(
      createTaskDocument(
        { task: 'GAM-71', title: 'Plan', role: 'plan' },
        { recordId: id },
        {
          hosted: {
            baseUrl: 'https://unreachable.example.test',
            token: 'test',
            fetch: async () => {
              throw new Error('hosted hub unavailable')
            },
          },
        },
      ),
    ).rejects.toThrow('hosted hub unavailable')
  })
})

const SECTIONED = SHAPED.replace('## Acceptance', '## Requirements\n\nRule.\n\n## Acceptance')

describe('requirements in one place', () => {
  const previousHostedUrl = process.env.BOTTEGA_HOSTED_URL
  const local = { baseUrl: '' }

  beforeAll(() => {
    delete process.env.BOTTEGA_HOSTED_URL
  })
  beforeEach(resetFixtureStore)
  afterAll(() => {
    if (previousHostedUrl === undefined) delete process.env.BOTTEGA_HOSTED_URL
    else process.env.BOTTEGA_HOSTED_URL = previousHostedUrl
  })

  const documented = async () => {
    const task = await createTask({ body: SHAPED, project: 'beta', title: 'One place' })
    await createTaskDocument({ task: task.key, title: 'Requirements', role: 'requirements' }, {})
    return task
  }

  test('a description gains no section beside a Requirements document', async () => {
    const { key } = await documented()
    const refusal =
      /task\.description-shape[\s\S]*task set [A-Z]+-\d+ [\s\S]*task doc set [A-Z]+-\d+\/1/
    await expect(
      setTaskBody(key, {}, SECTIONED, taskBodyVersion(SHAPED), { hosted: local }),
    ).rejects.toThrow(refusal)
    await expect(
      setTask(key, {}, { body: SECTIONED }, UNATTRIBUTED, { force: true, hosted: local }),
    ).rejects.toThrow(refusal)
    await setTask(key, {}, { title: 'Title only' }, UNATTRIBUTED, { hosted: local })

    installRefusalPass({
      pass: (code) => code === 'task.description-shape',
      remedy: () => ({ kind: 'edit', text: 'pass it' }),
    })
    const passed = await setTaskBody(key, {}, SECTIONED, taskBodyVersion(SHAPED), {
      hosted: local,
    }).finally(() => installRefusalPass(null))
    expect(passed.body).toBe(SECTIONED)

    await setTask(key, {}, { title: 'Still titled' }, UNATTRIBUTED, { hosted: local })
    const removed = await setTaskBody(key, {}, SHAPED, taskBodyVersion(SECTIONED), {
      hosted: local,
    })
    expect(removed.body).toBe(SHAPED)
  })

  test('a Requirements document is refused while the description holds the section', async () => {
    const task = await createTask({ body: SECTIONED, project: 'beta', title: 'Section held' })
    const create = () =>
      createTaskDocument({ task: task.key, title: 'Requirements', role: 'requirements' }, {})
    await expect(create()).rejects.toThrow(
      /task\.document-shape[\s\S]*task set [\s\S]*task doc put/,
    )
    const plan = await createTaskDocument({ task: task.key, title: 'Plan', role: 'plan' }, {})
    await expect(
      updateTaskDocument(plan.id, {
        role: 'requirements',
        title: 'Requirements',
        expectedVersion: plan.version,
      }),
    ).rejects.toThrow('task.document-shape')

    installRefusalPass({
      pass: (code) => code === 'task.document-shape',
      remedy: () => ({ kind: 'edit', text: 'pass it' }),
    })
    const held = await create().finally(() => installRefusalPass(null))
    const version = held.version
    await expect(
      updateTaskDocument(held.id, { body: 'new', expectedVersion: version }),
    ).rejects.toThrow('task.document-shape')
    const same = await updateTaskDocument(held.id, { body: held.body, expectedVersion: version })
    await deleteTaskDocument(same.id)
    expect((await listTaskDocuments(task.key)).map((row) => row.role)).toEqual(['plan'])
  })

  test('a hosted write reads the other half from the record, and refuses unread', async () => {
    seed(hostedTask.key, 'workshop')
    const requests: string[] = []
    let reachable = true
    const hosted = {
      baseUrl: 'https://hub.example.test',
      token: 'test',
      fetch: async (input: string | URL, init?: RequestInit) => {
        requests.push(`${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`)
        if (!reachable) return new Response('{"error":"down"}', { status: 503 })
        return Response.json({
          task: { ...hostedTask, body: SECTIONED },
          comments: [],
          documents: [{ ...hostedDocument, role: 'requirements', title: 'Requirements' }],
        })
      },
    }
    const scope = { project: 'workshop' }
    const write = () => setTaskBody(hostedTask.key, scope, SECTIONED, '1', { hosted })
    const create = () =>
      createTaskDocument(
        { task: hostedTask.key, title: 'Requirements', role: 'requirements' },
        scope,
        { hosted },
      )
    await expect(write()).rejects.toThrow('task.description-shape')
    await expect(create()).rejects.toThrow('task.document-shape')
    await expect(
      updateTaskDocument(
        `${hostedTask.key}/1`,
        { body: 'new', expectedVersion: hostedDocument.version },
        { hosted, scope },
      ),
    ).rejects.toThrow('task.document-shape')
    reachable = false
    await expect(write()).rejects.toThrow()
    await expect(create()).rejects.toThrow()
    expect(requests.filter((request) => request.startsWith('POST'))).toEqual([])
  })
})
