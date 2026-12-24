import { expect, test } from 'bun:test'
import { newRecordId } from '../../../shared/record-id.ts'
import { addProject } from '../../test/fixtures/offline-branch-landing.ts'
import { addRun } from '../../test/fixtures/store.ts'
import { db } from '../database/db.ts'
import {
  missingWorkflowTextMessage,
  WorkflowTextNotHeldError,
} from '../workflow/workflow-text-missing.ts'
import { prepareRunDispatchRulings } from './run-dispatch-rulings.ts'

const missingAttachmentReader = (token: string) => async () => {
  const missing = missingWorkflowTextMessage(token, 'local-authoritative')
  throw new WorkflowTextNotHeldError(missing.condition, missing.remedy)
}

test('retry-root carries rulings and claim links from the retained parent task', async () => {
  const projectRecordId = addProject('retry-rulings', '/work/retry-rulings')
  const parent = addRun({ agent: 'codex', job: 'implement', projectRecordId })
  db().query('UPDATE run SET task_record_id=? WHERE record_id=?').run('parent-task-id', parent)
  db()
    .query(
      `INSERT INTO question
       (number,record_id,run_record_id,asked_at,question,answer,answered_at,answerer_kind)
       VALUES ((SELECT COALESCE(MAX(number),0)+1 FROM question),?,?,?,'keep the parent task','yes',?,'operator')`,
    )
    .run(newRecordId(), parent, '2026-10-01T00:00:00.000Z', '2026-10-01T00:01:00.000Z')

  const prepared = await prepareRunDispatchRulings({
    firstTurn: true,
    workspaceSource: 'retained',
    parentRunRecordId: parent,
    projectName: null,
    projectRecordId: null,
    key: 'OTHER-42',
    repoJob: true,
    callerCwd: '/work/retry-rulings',
    probe: false,
    specFromWorkflowStep: false,
    spec: 'retry spec',
  })

  expect(prepared.links).toEqual({
    taskRecordId: 'parent-task-id',
    projectRecordId,
  })
  expect(prepared.section).toContain('keep the parent task')
  expect(prepared.questionIds).toHaveLength(1)
})

test('a retained non-first turn keeps parent links without carrying rulings', async () => {
  const projectRecordId = addProject('retained-rulings', '/work/retained-rulings')
  const parent = addRun({ agent: 'codex', job: 'implement', projectRecordId })
  db().query('UPDATE run SET task_record_id=? WHERE record_id=?').run('parent-task-id', parent)
  db()
    .query(
      `INSERT INTO question
       (number,record_id,run_record_id,asked_at,question,answer,answered_at,answerer_kind)
       VALUES ((SELECT COALESCE(MAX(number),0)+1 FROM question),?,?,?,'keep the parent task','yes',?,'operator')`,
    )
    .run(newRecordId(), parent, '2026-10-01T00:00:00.000Z', '2026-10-01T00:01:00.000Z')

  const prepared = await prepareRunDispatchRulings({
    firstTurn: false,
    workspaceSource: 'retained',
    parentRunRecordId: parent,
    projectName: null,
    projectRecordId: null,
    key: null,
    repoJob: true,
    callerCwd: '/work/retained-rulings',
    probe: false,
    specFromWorkflowStep: false,
    spec: 'retained spec',
  })

  expect(prepared.links).toEqual({
    taskRecordId: 'parent-task-id',
    projectRecordId,
  })
  expect(prepared.section).toBe('')
  expect(prepared.questionIds).toEqual([])
})

test('task text is carried only on the first turn of a keyed writing job', async () => {
  const projectName = 'task-text-dispatch'
  const projectRecordId = addProject(projectName, `/work/${projectName}`)
  const parent = addRun({ agent: 'codex', job: 'implement', projectRecordId })
  const reads: string[] = []
  const taskTextReader = async (_project: unknown, key: string) => {
    reads.push(key)
    return {
      available: true as const,
      recordId: null,
      key,
      title: 'Carried title',
      body: 'Carried body',
      comments: [],
    }
  }
  const base = {
    workspaceSource: 'retained' as const,
    parentRunRecordId: parent,
    projectName,
    projectRecordId,
    repoJob: true,
    callerCwd: `/work/${projectName}`,
    probe: false,
    specFromWorkflowStep: false,
    spec: 'task text spec',
  }

  const first = await prepareRunDispatchRulings(
    { ...base, firstTurn: true, writesJob: true, key: 'DEV-2222' },
    { taskTextReader },
  )
  expect(first.taskText).toContain('DEV-2222 — Carried title')
  expect(first.taskText).toContain('Carried body')
  expect(reads).toEqual(['DEV-2222'])

  for (const input of [
    { firstTurn: false, writesJob: true, key: 'DEV-2222' },
    { firstTurn: true, writesJob: false, key: 'DEV-2222' },
    { firstTurn: true, writesJob: true, key: null },
  ]) {
    const prepared = await prepareRunDispatchRulings({ ...base, ...input }, { taskTextReader })
    expect(prepared.taskText).toBe('')
  }
  expect(reads).toEqual(['DEV-2222'])
})

test('resolves an attachment token carried only by task text', async () => {
  const token = `attached-text:${newRecordId()}`
  const projectRecordId = addProject('task-text-attachment', '/work/task-text-attachment')
  const prepared = await prepareRunDispatchRulings(
    {
      firstTurn: true,
      workspaceSource: 'new',
      parentRunRecordId: null,
      projectName: 'task-text-attachment',
      projectRecordId,
      key: 'DEV-2357',
      repoJob: true,
      callerCwd: '/work/task-text-attachment',
      probe: false,
      writesJob: true,
      specFromWorkflowStep: false,
      spec: 'spec without an attachment token',
    },
    {
      taskTextReader: async (_project, key) => ({
        available: true,
        recordId: null,
        key,
        title: 'Attached design',
        body: `Read ${token}`,
        comments: [],
      }),
      attachmentReader: async () => ({
        kind: 'live',
        id: token.slice('attached-text:'.length),
        cursor: 7,
        stepSlug: 'design',
        body: 'Design body from the task text attachment.',
      }),
    },
  )

  expect(prepared.carriedAttachments).toContain('Design body from the task text attachment.')
})

test('an unbound spec with a dead attachment token warns and preserves the written prompt', async () => {
  const token = `attached-text:${newRecordId()}`
  const projectRecordId = addProject('spec-attachment-warning', '/work/spec-attachment-warning')
  const warnings: string[] = []

  const prepared = await prepareRunDispatchRulings(
    {
      firstTurn: true,
      workspaceSource: 'new',
      parentRunRecordId: null,
      projectName: 'spec-attachment-warning',
      projectRecordId,
      key: 'DEV-2476',
      repoJob: true,
      callerCwd: '/work/spec-attachment-warning',
      probe: false,
      specFromWorkflowStep: false,
      spec: `Read ${token}`,
    },
    {
      attachmentReader: missingAttachmentReader(token),
      warningWriter: (warning) => warnings.push(warning),
    },
  )

  expect(warnings).toHaveLength(1)
  expect(warnings[0]).toContain(`${token} (from spec)`)
  expect(prepared.carriedAttachments).toContain(`${token} — unresolved (from spec)`)
})

test('a workflow-bound spec with a dead attachment token still refuses', async () => {
  const token = `attached-text:${newRecordId()}`
  const projectRecordId = addProject('bound-spec-refusal', '/work/bound-spec-refusal')

  await expect(
    prepareRunDispatchRulings(
      {
        firstTurn: true,
        workspaceSource: 'new',
        parentRunRecordId: null,
        projectName: 'bound-spec-refusal',
        projectRecordId,
        key: 'DEV-2476',
        repoJob: true,
        callerCwd: '/work/bound-spec-refusal',
        probe: false,
        specFromWorkflowStep: true,
        spec: `Read ${token}`,
      },
      { attachmentReader: missingAttachmentReader(token) },
    ),
  ).rejects.toThrow(`${token} (from spec)`)
})

test('a dead attachment token carried only by a ruling refuses dispatch', async () => {
  const token = `attached-text:${newRecordId()}`
  const questionRecordId = newRecordId()
  const projectRecordId = addProject('ruling-attachment-refusal', '/work/ruling-refusal')
  const parent = addRun({ agent: 'codex', job: 'implement', projectRecordId })
  db().query('UPDATE run SET task_record_id=? WHERE record_id=?').run('ruling-task-id', parent)
  db()
    .query(
      `INSERT INTO question
       (number,record_id,run_record_id,asked_at,question,answer,answered_at,answerer_kind)
       VALUES ((SELECT COALESCE(MAX(number),0)+1 FROM question),?,?,?,?,'yes',?,'operator')`,
    )
    .run(
      questionRecordId,
      parent,
      '2026-10-01T00:00:00.000Z',
      `Should we read ${token}?`,
      '2026-10-01T00:01:00.000Z',
    )

  await expect(
    prepareRunDispatchRulings(
      {
        firstTurn: true,
        workspaceSource: 'retained',
        parentRunRecordId: parent,
        projectName: null,
        projectRecordId: null,
        key: 'DEV-2476',
        repoJob: true,
        callerCwd: '/work/ruling-refusal',
        probe: false,
        specFromWorkflowStep: false,
        spec: 'spec without an attachment token',
      },
      { attachmentReader: missingAttachmentReader(token) },
    ),
  ).rejects.toThrow(`${token} (from task rulings (question ${questionRecordId}))`)
})

test('writes a task-text attachment warning while resolving before a run is claimed', async () => {
  const token = `attached-text:${newRecordId()}`
  const projectRecordId = addProject('task-text-attachment-warning', '/work/task-text-warning')
  const written: string[] = []
  const missing = missingWorkflowTextMessage(token, 'local-authoritative')
  const prepared = await prepareRunDispatchRulings(
    {
      firstTurn: true,
      workspaceSource: 'new',
      parentRunRecordId: null,
      projectName: 'task-text-attachment-warning',
      projectRecordId,
      key: 'DEV-2476',
      repoJob: true,
      callerCwd: '/work/task-text-warning',
      probe: false,
      writesJob: true,
      specFromWorkflowStep: false,
      spec: 'spec without an attachment token',
    },
    {
      taskTextReader: async (_project, key) => ({
        available: true,
        recordId: null,
        key,
        title: 'Missing attachment',
        body: `Read ${token}`,
        comments: [],
      }),
      attachmentReader: async () => {
        throw new WorkflowTextNotHeldError(missing.condition, missing.remedy)
      },
      warningWriter: (warning) => written.push(warning),
    },
  )

  expect(written).toEqual([`orch: warning: ${prepared.attachmentWarnings[0]}`])
  expect(written[0]).toContain(token)
  expect(written[0]).toContain('from task text')
  expect(prepared.carriedAttachments).toContain(`${token} — unresolved (from task text)`)
  expect(prepared.carriedAttachments).toContain(missing.condition)
})
