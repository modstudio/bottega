import { afterEach, expect, test } from 'bun:test'
import { hostedRouteTestConfig } from '../test/hosted-route-fixture.ts'
import { HOSTED_WRITE_ROUTES } from './hosted-write-routes.ts'
import { createNote } from './note.ts'
import { noteApi } from './note-api.ts'
import { installRefusalPass } from './refusal-pass-port.ts'
import { taskApi } from './task-api.ts'

const SPACE = '01990000-0000-7000-8000-000000003090'
const NOTE = '01990000-0000-7000-8000-000000003091'
const SHAPED = '## Objective\n\nWhat.\n\n## Acceptance criteria\n\n- [ ] Done.'
const LONG = 'x'.repeat(201)

afterEach(() => installRefusalPass(null))

const identity = (async () =>
  Response.json({
    user: { id: 'user-1' },
    activeSpaceId: SPACE,
    memberships: [{ space_id: SPACE, slug: 'active', permission: 'write' }],
  })) as unknown as typeof fetch

/** Sends one create through the route with a writer that records what reached it. */
async function post(path: string, body: Record<string, unknown>) {
  const written: unknown[] = []
  const writer = async (...args: unknown[]) => {
    written.push(args.slice(2))
    return { id: 'row' }
  }
  const request = new Request(`https://hub.example.test${path}`, {
    method: 'POST',
    headers: { authorization: 'Bearer test', 'x-record-space': SPACE },
    body: JSON.stringify(body),
  })
  const response = path.startsWith('/v1/tasks')
    ? await taskApi(request, hostedRouteTestConfig, {
        fetch: identity as never,
        create: writer as never,
        createDocument: writer as never,
      })
    : await noteApi(request, hostedRouteTestConfig, {
        fetch: identity,
        create: writer,
        outsideCreate: writer,
        promote: writer,
      })
  return { status: response!.status, body: await response!.json(), written }
}

const note = { project: 'hub', anchor: '{}' }

/** Each judged create route with a request that breaks one rule of its shape. */
const JUDGED: Record<string, { path: string; code: string; bad: Record<string, unknown> }> = {
  '/v1/tasks': {
    path: '/v1/tasks',
    code: 'task.title-shape',
    bad: { project: 'hub', title: LONG, body: SHAPED },
  },
  '/v1/tasks/:key/documents': {
    path: '/v1/tasks/DEV-1/documents',
    code: 'task.document-shape',
    bad: { title: 'Plan', role: 'plan', body: 'x'.repeat(15_001), version: 'v' },
  },
  '/v1/notes': { path: '/v1/notes', code: 'note.text-shape', bad: { ...note, text: LONG } },
  '/v1/notes/outside': {
    path: '/v1/notes/outside',
    code: 'note.text-shape',
    bad: { ...note, text: LONG },
  },
  '/v1/notes/:id/promote': {
    path: `/v1/notes/${NOTE}/promote`,
    code: 'task.title-shape',
    bad: { title: LONG },
  },
}

const UNJUDGED: Record<string, string> = {
  '/v1/tasks/presence': 'reads which keys exist',
  '/v1/tasks/lookup': 'reads tasks by key',
  '/v1/notes/reap': 'marks and deletes existing notes and writes no note text',
}

test('every task and note create route is judged or listed with a reason', () => {
  const creates = HOSTED_WRITE_ROUTES.filter(
    (route) => route.method === 'POST' && (route.owner === 'tasks' || route.owner === 'notes'),
  )
  expect(creates.map((route) => route.path).filter((path) => !UNJUDGED[path])).toEqual(
    expect.arrayContaining(Object.keys(JUDGED)),
  )
  expect(creates.filter((route) => !JUDGED[route.path] && !UNJUDGED[route.path])).toEqual([])
})

test('a judged route answers 422 with the rule and remedy, and writes only a passed code', async () => {
  for (const [route, { path, code, bad }] of Object.entries(JUDGED)) {
    const refused = await post(path, { ...bad, passedRefusals: ['task.possible-duplicate'] })
    expect({ route, status: refused.status, written: refused.written }).toEqual({
      route,
      status: 422,
      written: [],
    })
    expect(refused.body.error).toContain('refusing the')
    expect(refused.body.remedy).toContain(`--override ${code}`)

    const passed = await post(path, { ...bad, passedRefusals: [code] })
    expect({ route, writes: passed.written.length }).toEqual({ route, writes: 1 })
    expect(JSON.stringify(passed.written)).not.toContain('passedRefusals')
  }
})

const RICH = '{"type":"doc","content":[]}'

test('a field that is not markdown text is refused under its code, and stored as text once passed', async () => {
  const task = { project: 'hub', title: 'Short', body: SHAPED }
  const document = { title: 'Plan', role: 'plan', body: 'Steps.' }
  const filed = { ...note, text: 'A point.' }
  const promotion = `/v1/notes/${NOTE}/promote`
  for (const [path, body, field, code] of [
    ['/v1/tasks', task, 'title', 'task.title-shape'],
    ['/v1/tasks', task, 'body', 'task.description-shape'],
    ['/v1/tasks/DEV-1/documents', document, 'title', 'task.document-type'],
    ['/v1/tasks/DEV-1/documents', document, 'body', 'task.document-shape'],
    ['/v1/notes', filed, 'text', 'note.text-shape'],
    ['/v1/notes/outside', filed, 'text', 'note.text-shape'],
    [promotion, {}, 'title', 'task.title-shape'],
  ] as const)
    for (const value of [5, { type: 'doc' }, RICH]) {
      const sent = { ...body, [field]: value }
      const refused = await post(path, sent)
      expect({ path, field, status: refused.status, written: refused.written }).toEqual({
        path,
        field,
        status: 422,
        written: [],
      })
      expect(refused.body.error).toContain(`'${field}'`)
      expect(refused.body.remedy).toContain(`--override ${code}`)

      const passed = await post(path, { ...sent, passedRefusals: [code] })
      const stored = typeof value === 'string' ? value : JSON.stringify(value)
      expect(JSON.stringify(passed.written)).toContain(JSON.stringify(stored).slice(1, -1))
      expect(passed.written).toHaveLength(1)
    }
})

test('a conforming create and a sighting are written', async () => {
  for (const [path, body] of [
    ['/v1/tasks', { project: 'hub', title: 'Short', body: SHAPED }],
    ['/v1/tasks/DEV-1/documents', { title: 'Plan', role: 'plan', body: 'Steps.' }],
    ['/v1/notes', { ...note, text: 'A point.' }],
    ['/v1/notes', { ...note, text: '', sameAs: NOTE }],
    [`/v1/notes/${NOTE}/promote`, { task: 'DEV-1' }],
  ] as const)
    expect((await post(path, body)).written).toHaveLength(1)
})

test('an outside note sends the code its override passed, and nothing otherwise', async () => {
  const sent: Record<string, unknown>[] = []
  const hosted = {
    baseUrl: 'https://hub.example.test',
    token: 'test',
    fetch: async (_input: string, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body)))
      return Response.json({ id: NOTE, number: 1, project: 'outside-shape' }, { status: 201 })
    },
  }
  installRefusalPass({
    pass: (code) => code === 'note.text-shape',
    remedy: () => ({ kind: 'edit', text: 'override' }),
  })
  for (const text of [LONG, 'A conforming point.'])
    await createNote(
      { project: 'outside-shape', text, cwd: '/fixtures/repos/workshop' },
      { hosted },
    )
  expect(sent.map((body) => body.passedRefusals)).toEqual([['note.text-shape'], undefined])
})
