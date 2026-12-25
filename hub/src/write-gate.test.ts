import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { resetFixtureStore } from '../test/run-fixtures.ts'
import { createNote, type NoteAnchor } from './note.ts'
import { installRefusalPass } from './refusal-pass-port.ts'
import {
  commentTask,
  createTask,
  editTaskComment,
  prepareDoneTransition,
  showTask,
} from './task.ts'
import { UNATTRIBUTED } from './task-attribution.ts'
import { createTaskDocument, updateTaskDocument } from './task-document.ts'
import { assertCommentText } from './write-gate.ts'
import { installWriteGatePort } from './write-gate-port.ts'

const SHAPED = '## Objective\n\nWhat.\n\n## Acceptance criteria\n\n- [ ] Done.'
/** Split so the repository's own spelling check does not read the fixture as prose. */
const MISSPELLED = ['rec', 'ieve'].join('')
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
  test('secret-shaped, over-limit text is refused without asking the override pass', async () => {
    const asked: string[] = []
    installRefusalPass({
      pass: (code) => asked.push(code) > 0,
      remedy: () => ({ kind: 'edit', text: 'unused' }),
    })
    try {
      const text = `token ${SECRET} ${'x'.repeat(1001)}`
      await expect(createNote({ text, anchor })).rejects.toThrow('refusal: note.secret-text')
      await expect(assertCommentText('WOR-1', text)).rejects.toThrow('secret-shaped')
      expect(asked).toEqual([])
    } finally {
      installRefusalPass(null)
    }
  })

  test('a misspelled abandon reason still becomes the close comment', async () => {
    const task = await createTask({ project: 'workshop', title: 'abandon reason', body: SHAPED })
    const scope = { project: 'workshop' }
    const current = (await showTask(task.key, scope)).task
    await prepareDoneTransition(current, UNATTRIBUTED, {
      abandonReason: `we did not ${MISSPELLED} the branch`,
      classify: async () => ({
        operator: [{ branch: 'b', state: 'unmerged', commitsNotOnTrunk: 1 }],
        errors: [],
      }),
    } as unknown as Parameters<typeof prepareDoneTransition>[2])
    const comments = (await showTask(task.key, scope)).comments
    expect(comments.map((row) => row.body).join()).toContain(`did not ${MISSPELLED}`)
  })

  test.each([
    ['x'.repeat(201), 'note.text-shape'],
    [`token ${SECRET}`, 'note.secret-text'],
    [`the gate did not ${MISSPELLED} it`, 'note.prose'],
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
    await createTaskDocument({ ...input, title: 'Plan', role: 'plan' }, scope)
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
