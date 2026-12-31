/** Each writing verb refuses a wrong shape at its own boundary. */
import { afterAll, beforeAll, expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../shared/brand.ts'
import { declareFixtureProjectSpace } from '../test/fixture-project-space.ts'
import { noteHostedFetch } from '../test/note-hosted-fetch.ts'
import { resetFixtureStore } from '../test/run-fixtures.ts'
import { writeTransaction } from './db.ts'
import { createNote, promoteNote } from './note.ts'
import { createTask, setTask, setTaskBody, showTask } from './task.ts'
import { UNATTRIBUTED } from './task-attribution.ts'
import { taskBodyVersion } from './task-detail.ts'
import { createAdvertisedTrackerTaskKey } from './tracker-new.ts'

const SHAPED = '## Objective\n\nWhat.\n\n## Acceptance criteria\n\n- [ ] Done.'
const LONG = 'x'.repeat(81)
const UNSHAPED = '## Objective\n\nOnly.'
const TITLE_REFUSAL = /at most 80[\s\S]*task\.title-shape/
const BODY_REFUSAL = /Acceptance criteria[\s\S]*task\.description-shape/

beforeAll(resetFixtureStore)
afterAll(resetFixtureStore)
declareFixtureProjectSpace('workshop', 'workshop')

const local = { baseUrl: '' }

function seedTask(): string {
  const stamp = new Date().toISOString()
  writeTransaction((conn) =>
    conn
      .query(
        `INSERT INTO task
        (record_id,key,project,title,status,status_category,source,first_seen,last_seen)
       VALUES (?, 'BET-1', 'beta', 'seed', 'open', 'open', 'local', ?, ?)`,
      )
      .run(Bun.randomUUIDv7(), stamp, stamp),
  )
  return 'BET-1'
}

test('create refuses a long title', async () => {
  await expect(createTask({ project: 'workshop', title: LONG, body: SHAPED })).rejects.toThrow(
    TITLE_REFUSAL,
  )
  await expect(createTask({ project: 'workshop', title: 'ok' })).rejects.toThrow(
    /task\.description-shape/,
  )
})

test('set body and set refuse a wrong shape', async () => {
  const key = seedTask()
  const scope = { project: 'beta' }
  await expect(
    setTaskBody(key, scope, UNSHAPED, taskBodyVersion(null), { hosted: local }),
  ).rejects.toThrow(BODY_REFUSAL)
  await expect(
    setTask(key, scope, { title: LONG }, UNATTRIBUTED, { hosted: local }),
  ).rejects.toThrow(TITLE_REFUSAL)
})

test('tracker-new refuses a wrong description before calling the tracker', async () => {
  const client = {} as Parameters<typeof createAdvertisedTrackerTaskKey>[0]
  const project = { name: 'tracked', settings: {} }
  await expect(
    createAdvertisedTrackerTaskKey(client, project, {
      title: 'ok',
      body: UNSHAPED,
      status: 'Open',
    }),
  ).rejects.toThrow(BODY_REFUSAL)
})

test('note promotion refuses a long title', async () => {
  const note = await createNote(
    { text: `long title ${PLATFORM_SLUG}`, cwd: '/fixtures/repos/workshop', forceNew: true },
    {
      hosted: { baseUrl: 'https://hub.example.test', token: 'test', fetch: noteHostedFetch },
    },
  )
  await expect(promoteNote(note.note.record_id, { title: LONG })).rejects.toThrow(TITLE_REFUSAL)
})

test('a task closed long ago is still shown by its key', async () => {
  const old = '2020-01-01T00:00:00.000Z'
  writeTransaction((conn) =>
    conn
      .query(
        `INSERT INTO task
        (record_id,key,project,title,status,status_category,source,first_seen,last_seen,closed_at,updated_at)
       VALUES (?, 'BET-2', 'beta', 'old', 'done', 'done', 'local', ?, ?, ?, ?)`,
      )
      .run(Bun.randomUUIDv7(), old, old, old, old),
  )
  expect((await showTask('BET-2')).task.title).toBe('old')
})
