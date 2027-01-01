import { expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { db } from '../database/db.ts'
import { readHarnessSession } from '../harness-session/harness-session.ts'
import { taskFlowReadStore } from '../workflow/task-flow-store.ts'
import { seedCurrentWorkflowTreeFixture } from '../workflow/workflow-store.fixture.ts'
import { clearSessionPrompt, sessionPromptMarkerPath } from './session-prompt-marker.ts'
import { startSession } from './session-start.ts'

const repositoryRoot = resolve(fileURLToPath(new URL('../../..', import.meta.url)))

test('two starts for one session reuse one keyless explore cursor', async () => {
  const session = newRecordId()
  seedCurrentWorkflowTreeFixture(db(), ['explore'], 'session start fixture', repositoryRoot)

  const first = await startSession({ database: db(), cwd: repositoryRoot, session })
  const second = await startSession({ database: db(), cwd: repositoryRoot, session })
  const cursors = await taskFlowReadStore(db()).listOpenStages({
    project: 'fixture',
    sessionId: session,
  })

  expect(second.cursor).toBe(first.cursor)
  expect(cursors).toHaveLength(1)
  expect(cursors[0]).toMatchObject({
    id: first.cursor,
    workflow_slug: 'explore',
    workflow_key: '',
    session_id: session,
  })

  const otherSession = newRecordId()
  const other = await startSession({ database: db(), cwd: repositoryRoot, session: otherSession })
  const otherCursors = await taskFlowReadStore(db()).listOpenStages({
    project: 'fixture',
    sessionId: otherSession,
  })

  expect(other.cursor).not.toBe(first.cursor)
  expect(otherCursors).toHaveLength(1)
  expect(otherCursors[0]).toMatchObject({
    id: other.cursor,
    workflow_slug: 'explore',
    workflow_key: '',
    session_id: otherSession,
  })
})

test('a harness start publishes the current session through the session service', async () => {
  const session = newRecordId()
  seedCurrentWorkflowTreeFixture(db(), ['explore'], 'session publication fixture', repositoryRoot)
  const givenPid = 424_240
  const resolvedPid = 424_241

  await startSession({
    database: db(),
    cwd: repositoryRoot,
    session,
    harnessPid: givenPid,
    source: 'compact',
    observeProcessTable: () => ({
      facts: [
        {
          pid: givenPid,
          ppid: resolvedPid,
          pgid: givenPid,
          cpu: 0,
          command: '/bin/dash -c hook',
          ageSeconds: 1,
          startTime: 'shell-start',
          cwd: null,
          cwdVerified: false,
        },
        {
          pid: resolvedPid,
          ppid: 1,
          pgid: resolvedPid,
          cpu: 0,
          command: 'claude',
          ageSeconds: 1,
          startTime: 'harness-start',
          cwd: null,
          cwdVerified: false,
        },
      ],
      error: null,
    }),
    observeHarnessStartTime: () => 'harness-start',
  })

  expect(readHarnessSession({ pid: givenPid, startTime: 'harness-start' })).toEqual({
    kind: 'absent',
  })
  expect(readHarnessSession({ pid: resolvedPid, startTime: 'harness-start' })).toEqual({
    kind: 'published',
    publication: expect.objectContaining({
      session,
      harness: 'claude-code',
      source: 'compact',
    }),
  })
})

test('a failed harness publication preserves the cursor and names the remedy', async () => {
  const session = newRecordId()
  seedCurrentWorkflowTreeFixture(db(), ['explore'], 'failed publication fixture', repositoryRoot)

  const result = await startSession({
    database: db(),
    cwd: repositoryRoot,
    session,
    harnessPid: 42,
    observeProcessTable: () => ({
      facts: [
        {
          pid: 42,
          ppid: 1,
          pgid: 42,
          cpu: 0,
          command: 'claude',
          ageSeconds: 1,
          startTime: 'harness-start',
          cwd: null,
          cwdVerified: false,
        },
      ],
      error: null,
    }),
    observeHarnessStartTime: () => null,
  })

  expect(result.cursor).toBeNumber()
  expect(result.line).toContain(`cursor ${result.cursor} explore`)
  expect(result.line).toContain('could not establish harness pid 42 process start time')
  expect(result.line).toContain('start a new Claude session or run /clear')
})

test('a process-table refusal names its reason and publishes nothing', async () => {
  const session = newRecordId()
  seedCurrentWorkflowTreeFixture(db(), ['explore'], 'refused publication fixture', repositoryRoot)
  const harnessPid = 424_250
  const processStartTime = 'would-be-publication-start'

  const allShells = await startSession({
    database: db(),
    cwd: repositoryRoot,
    session,
    harnessPid,
    observeProcessTable: () => ({
      facts: [
        {
          pid: harnessPid,
          ppid: 1,
          pgid: harnessPid,
          cpu: 0,
          command: '/bin/dash -c hook',
          ageSeconds: 1,
          startTime: 'shell-start',
          cwd: null,
          cwdVerified: false,
        },
        {
          pid: 1,
          ppid: 0,
          pgid: 1,
          cpu: 0,
          command: '/sbin/init',
          ageSeconds: 1,
          startTime: 'init-start',
          cwd: null,
          cwdVerified: false,
        },
      ],
      error: null,
    }),
    observeHarnessStartTime: () => processStartTime,
  })
  const unreadable = await startSession({
    database: db(),
    cwd: repositoryRoot,
    session: newRecordId(),
    harnessPid,
    observeProcessTable: () => ({ facts: [], error: 'ps exited 1' }),
    observeHarnessStartTime: () => processStartTime,
  })

  expect(allShells.line).toContain('process ancestry reaches root at pid 1')
  expect(allShells.line).toContain(`${PLATFORM_SLUG} session start --harness-pid ${harnessPid}`)
  expect(unreadable.line).toContain('process table unavailable')
  expect(unreadable.line).toContain('ps exited 1')
  expect(unreadable.line).toContain(`${PLATFORM_SLUG} session start --harness-pid ${harnessPid}`)
  expect(readHarnessSession({ pid: harnessPid, startTime: processStartTime })).toEqual({
    kind: 'absent',
  })
  expect(readHarnessSession({ pid: 1, startTime: processStartTime })).toEqual({ kind: 'absent' })
})

test('names the open task-bound cursor when composing no explore cursor', async () => {
  const session = newRecordId()
  seedCurrentWorkflowTreeFixture(
    db(),
    ['explore'],
    'session start task-bound fixture',
    repositoryRoot,
  )
  const opened = await startSession({ database: db(), cwd: repositoryRoot, session })
  db()
    .query(
      "UPDATE workflow_cursor SET workflow_slug='plan-task',workflow_key='DEV-2323' WHERE number=?",
    )
    .run(opened.cursor)

  expect(await startSession({ database: db(), cwd: repositoryRoot, session })).toEqual({
    cursor: null,
    line: `cursor ${opened.cursor} plan-task DEV-2323 is open; session start composed no explore cursor`,
  })
})

test('trial SessionStart waits for the prompt and the prompt reuses its flow', async () => {
  const session = newRecordId()
  const database = db()
  seedCurrentWorkflowTreeFixture(database, ['work'], 'prompt workflow fixture', repositoryRoot)
  database.run(
    `UPDATE project SET settings=json_set(settings,'$.flowTrial',json('true'),'$.trunk','main') WHERE name='fixture'`,
  )
  const dependencies = { database, cwd: repositoryRoot, session }
  expect(await startSession(dependencies)).toMatchObject({ cursor: null })
  const selector = { project: 'fixture', sessionId: session }
  expect(await taskFlowReadStore(database).listOpenStages(selector)).toEqual([])
  try {
    const first = await startSession({ ...dependencies, source: 'user-prompt' })
    expect(first.line).toContain(`${PLATFORM_SLUG} workflow step work`)
    expect(await startSession({ ...dependencies, source: 'user-prompt' })).toEqual({
      cursor: first.cursor,
      line: '',
    })
    expect(await taskFlowReadStore(database).listOpenStages(selector)).toMatchObject([
      { id: first.cursor, workflow_slug: 'work', mode_slug: 'explore' },
    ])
  } finally {
    clearSessionPrompt(session)
  }
})

test('a prompt without flows is marked, so later prompts start nothing', async () => {
  const session = newRecordId()
  db().run("UPDATE project SET settings=json_remove(settings,'$.flowTrial') WHERE name='fixture'")
  const selector = { project: 'fixture', sessionId: session }
  try {
    expect(
      await startSession({ database: db(), cwd: repositoryRoot, session, source: 'user-prompt' }),
    ).toEqual({ cursor: null, line: '' })
    expect(existsSync(sessionPromptMarkerPath(session))).toBe(true)
    expect(await taskFlowReadStore(db()).listOpenStages(selector)).toEqual([])
  } finally {
    clearSessionPrompt(session)
  }
})
