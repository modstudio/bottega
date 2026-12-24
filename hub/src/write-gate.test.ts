import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { resetFixtureStore } from '../test/run-fixtures.ts'
import { createNote, type NoteAnchor } from './note.ts'
import { commentTask, createTask, editTaskComment, showTask } from './task.ts'
import { UNATTRIBUTED } from './task-attribution.ts'
import { createTaskDocument, updateTaskDocument } from './task-document.ts'
import { installWriteGatePort } from './write-gate-port.ts'

const SHAPED = '## Objective\n\nWhat.\n\n## Acceptance criteria\n\n- [ ] Done.'
const SECRET = `ghp_${'a1B2c3D4'.repeat(5)}`

const counted: string[] = []
beforeAll(() => {
  resetFixtureStore()
  installWriteGatePort({
    prose: () => ({ enabled: true, displayName: null }),
    recordRefusal: (code) => counted.push(code),
  })
})
afterAll(() => {
  installWriteGatePort(null)
  resetFixtureStore()
})

const anchor: NoteAnchor = {
  cwd: '/tmp',
  project: 'workshop',
  files: [],
  run_record_id: null,
  branch: null,
  commit: null,
  session_id: null,
}

describe('text write gate', () => {
  test.each([
    ['x'.repeat(201), 'note.text-shape'],
    [`token ${SECRET}`, 'note.secret-text'],
    ['the gate did not recieve it', 'note.prose'],
  ])('a note is refused and counted: %#', async (text, code) => {
    counted.length = 0
    await expect(createNote({ text, anchor })).rejects.toThrow()
    expect(counted).toEqual([code])
  })

  test('a comment is refused on create and edit, and an edit is judged against its prior text', async () => {
    const task = await createTask({ project: 'workshop', title: 'comment limits', body: SHAPED })
    const scope = { project: 'workshop' }
    await expect(commentTask(task.key, scope, 'x'.repeat(1001), UNATTRIBUTED)).rejects.toThrow(
      'task.comment-shape',
    )
    const comment = await commentTask(task.key, scope, 'fine', UNATTRIBUTED)
    await expect(
      editTaskComment(task.key, scope, comment.id, `token ${SECRET}`, UNATTRIBUTED),
    ).rejects.toThrow('secret-shaped')
    expect((await showTask(task.key, scope)).comments.map((row) => row.body)).toEqual(['fine'])
  })

  test('the filed issue report document is checked and other documents are not', async () => {
    const task = await createTask({
      project: 'workshop',
      title: 'filed issue attachment secrets',
      body: SHAPED,
    })
    const scope = { project: 'workshop' }
    const input = { task: task.key, body: `token ${SECRET}` }
    await expect(
      createTaskDocument({ ...input, title: 'Filed issue report' }, scope),
    ).rejects.toThrow('secret-shaped')
    await createTaskDocument({ ...input, title: 'Plan' }, scope)
    const report = await createTaskDocument(
      { task: task.key, title: 'Filed issue report', body: 'clean' },
      scope,
    )
    await expect(
      updateTaskDocument(
        report.label,
        { body: `token ${SECRET}`, expectedVersion: report.version },
        { scope },
      ),
    ).rejects.toThrow('secret-shaped')
  })
})
