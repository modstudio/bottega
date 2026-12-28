import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../shared/brand.ts'
import { resetFixtureStore } from '../test/run-fixtures.ts'
import { writeTransaction } from './db.ts'
import { createTask } from './task.ts'
import { getTaskDocument, listTaskDocuments, updateTaskDocument } from './task-document.ts'
import { assertNewVerbRole, assertSetVerbRole, putTaskDocument } from './task-document-put.ts'

const SHAPED = '## Objective\n\nWhat.\n\n## Acceptance criteria\n\n- [ ] Done.'
const task = () => createTask({ body: SHAPED, project: 'beta', title: 'Typed documents' })
const command = (key: string, role: string) =>
  `${PLATFORM_SLUG} task doc put ${key} --role ${role} --body-file <path>`

describe('task document put', () => {
  const previousHostedUrl = process.env.BOTTEGA_HOSTED_URL

  beforeAll(() => {
    delete process.env.BOTTEGA_HOSTED_URL
  })
  beforeEach(resetFixtureStore)
  afterAll(() => {
    if (previousHostedUrl === undefined) delete process.env.BOTTEGA_HOSTED_URL
    else process.env.BOTTEGA_HOSTED_URL = previousHostedUrl
  })

  test('creates the document of a type, then revises that one', async () => {
    const { key } = await task()
    const first = await putTaskDocument({ task: key, role: 'requirements', body: 'one' })
    const accepted = await putTaskDocument({ task: key, role: 'acceptance', body: 'table' })
    expect([first.created, first.document.title]).toEqual([true, 'Requirements'])
    expect([accepted.created, accepted.document.title]).toEqual([true, 'Acceptance'])

    const revised = await putTaskDocument({
      task: key,
      role: 'requirements',
      body: 'two',
      expectedVersion: first.document.version,
    })
    expect(revised.created).toBe(false)
    expect([revised.document.id, revised.document.body]).toEqual([first.document.id, 'two'])
    expect((await listTaskDocuments(key)).map(({ role }) => role)).toEqual([
      'requirements',
      'acceptance',
    ])
  })

  test('refuses a revision without the current version and prints it', async () => {
    const { key } = await task()
    const { document } = await putTaskDocument({ task: key, role: 'plan', body: 'one' })
    const retry = `${command(key, 'plan')} --version ${document.version}`
    for (const expectedVersion of [undefined, 'stale'])
      await expect(
        putTaskDocument({ task: key, role: 'plan', body: 'two', expectedVersion }),
      ).rejects.toThrow(retry)
    expect((await getTaskDocument(document.id)).body).toBe('one')
    await expect(
      putTaskDocument({ task: key, role: 'research', body: 'r', expectedVersion: 'v' }),
    ).rejects.toThrow(command(key, 'research'))
    await expect(putTaskDocument({ task: key, role: 'handoff', body: 'h' })).rejects.toThrow(
      'agent context set',
    )
  })

  test('a typed document keeps its type title, and an old one can still be edited', async () => {
    const { key } = await task()
    const { document } = await putTaskDocument({ task: key, role: 'plan', body: 'one' })
    await expect(updateTaskDocument(document.id, { title: 'Findings' })).rejects.toThrow(
      `task doc set ${document.label} --role plan --title Plan --version ${document.version}`,
    )
    writeTransaction((conn) =>
      conn
        .query(`UPDATE task_document SET title=? WHERE record_id=?`)
        .run(`${key} Plan`, document.id),
    )
    const revised = await putTaskDocument({
      task: key,
      role: 'plan',
      body: 'two',
      expectedVersion: document.version,
    })
    expect([revised.document.title, revised.document.body]).toEqual([`${key} Plan`, 'two'])
    await expect(updateTaskDocument(document.id, { role: 'research' })).rejects.toThrow(
      'task.document-type',
    )
  })

  test('the set verb gives no document the handoff role', () => {
    expect(() => assertSetVerbRole('dev-1/2', 'handoff')).toThrow(
      'agent context set --task DEV-1 --id handoff --kind handoff',
    )
    expect(() => assertSetVerbRole('a-record-id', 'handoff')).toThrow('--task <KEY>')
    expect(() => assertSetVerbRole('dev-1/2', 'plan')).not.toThrow()
  })

  test('the new verb writes no typed document', () => {
    expect(() => assertNewVerbRole('dev-1', 'plan')).toThrow(command('DEV-1', 'plan'))
    expect(() => assertNewVerbRole('dev-1', 'handoff')).toThrow(
      'agent context set --task DEV-1 --id handoff --kind handoff',
    )
    expect(() => assertNewVerbRole('dev-1', undefined)).not.toThrow()
  })
})
