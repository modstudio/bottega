import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { MAX_INJECT_DOC_BYTES } from '../../../shared/inject-doc-size.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { STATE_HOME_ENV } from '../../../shared/state-directory.ts'
import { installTaskRows } from '../../test/fixtures/task-reader.ts'
import { db } from '../database/db.ts'
import { migratedTestDatabase } from '../database/test-database.fixture.ts'
import { resumeFrontmatter } from '../doc/doc-resume-frontmatter.ts'
import { resumeWriteRefusal } from '../doc/doc-resume-write.ts'
import type { setDoc } from '../doc/docs.ts'
import { publishHarnessSession } from '../harness-session/harness-session.ts'
import type { ObservedHarnessSessionPublication } from '../harness-session/harness-session-decision.ts'
import { composeWorkflowWithCursor } from '../workflow/workflow-cursor.ts'
import { seedCurrentWorkflowTreeFixture } from '../workflow/workflow-store.fixture.ts'
import { workflowTextAttachmentTokens } from '../workflow/workflow-text.ts'
import {
  gatherSessionBriefInputs,
  listOpenSessions,
  type OpenSession,
  openSessionsFromFacts,
  type SessionBriefInputs,
  writeSessionBrief,
} from './session-brief.ts'

installTaskRows([])

const openSession = (session: string): OpenSession => ({
  session,
  harness: 'claude-code',
  pid: 42,
  presence: null,
})

const publication = (
  session: string,
  pid: number,
  observedIdentity: ObservedHarnessSessionPublication['observedIdentity'],
): ObservedHarnessSessionPublication => ({
  session,
  harness: 'claude-code',
  source: 'startup',
  published_at: '2026-12-13T00:00:00.000Z',
  identity: { pid, startTime: `start-${pid}` },
  observedIdentity,
})

test('open sessions come only from live harness publications and presence only enriches them', () => {
  const sessions = openSessionsFromFacts(
    [
      publication('live-with-presence', 11, 'live'),
      publication('dead', 12, 'dead'),
      publication('unknown', 13, 'unknown'),
    ],
    [
      {
        session: 'live-with-presence',
        project: 'fixture',
        cwd: '/fixture',
        currentTask: 'DEV-1',
      },
      {
        session: 'transcript-only-presence',
        project: 'fixture',
        cwd: '/fixture',
        currentTask: 'DEV-2',
      },
    ],
  )

  expect(sessions).toEqual([
    {
      session: 'live-with-presence',
      harness: 'claude-code',
      pid: 11,
      presence: {
        session: 'live-with-presence',
        project: 'fixture',
        cwd: '/fixture',
        currentTask: 'DEV-1',
      },
    },
  ])
})

test.serial('open sessions require presence on this machine and a live publication', async () => {
  const database = migratedTestDatabase()
  const stateRoot = mkdtempSync(join(tmpdir(), `${PLATFORM_SLUG}-session-brief-open-`))
  const priorStateRoot = process.env[STATE_HOME_ENV]
  process.env[STATE_HOME_ENV] = stateRoot
  const goneHarness = Bun.spawn([process.execPath, '-e', 'setInterval(() => {}, 1_000)'], {
    stdout: 'ignore',
    stderr: 'ignore',
  })
  const now = new Date().toISOString()
  const insertPresence = database.query(
    `INSERT INTO presence
     (session_id,harness,role,machine,project,cwd,current_task_key,first_seen,last_seen)
     VALUES (?,'claude-code',?,?,'fixture','/fixture','DEV-2851',?,?)`,
  )

  try {
    insertPresence.run('open-live', 'architect', hostname(), now, now)
    insertPresence.run('presence-only', 'architect', hostname(), now, now)
    insertPresence.run('publication-gone', 'architect', hostname(), now, now)
    publishHarnessSession({ pid: process.pid, session: 'open-live', source: 'test' })
    publishHarnessSession({ pid: goneHarness.pid, session: 'publication-gone', source: 'test' })
    goneHarness.kill()
    await goneHarness.exited

    expect(listOpenSessions(database)).toEqual([
      {
        session: 'open-live',
        harness: 'claude-code',
        pid: process.pid,
        presence: {
          session: 'open-live',
          project: 'fixture',
          cwd: '/fixture',
          currentTask: 'DEV-2851',
        },
      },
    ])
  } finally {
    goneHarness.kill()
    await goneHarness.exited
    database.close()
    rmSync(stateRoot, { recursive: true, force: true })
    if (priorStateRoot === undefined) delete process.env[STATE_HOME_ENV]
    else process.env[STATE_HOME_ENV] = priorStateRoot
  }
})

test.serial('session brief inputs state when an open session has no transcript', async () => {
  const database = migratedTestDatabase()
  const priorRoot = process.env.BOTTEGA_TRANSCRIPT_ROOT
  process.env.BOTTEGA_TRANSCRIPT_ROOT = ''
  try {
    const inputs = await gatherSessionBriefInputs(
      openSession('session-without-transcript'),
      database,
    )
    expect(inputs.transcriptPath).toBeNull()
    expect(inputs.transcriptExcerpt).toBeNull()
  } finally {
    database.close()
    if (priorRoot === undefined) delete process.env.BOTTEGA_TRANSCRIPT_ROOT
    else process.env.BOTTEGA_TRANSCRIPT_ROOT = priorRoot
  }
})

test.serial(
  'session brief inputs select stale context for clearing and keep fresh context',
  async () => {
    const database = migratedTestDatabase()
    seedCurrentWorkflowTreeFixture(database, ['explore'], 'session brief context fixture')
    const session = 'session-with-context'
    const taskRecordId = newRecordId()
    installTaskRows([
      {
        key: 'DEV-2851',
        record_id: taskRecordId,
        project: 'fixture',
        title: 'Session brief task',
        parent_key: null,
        status: 'active',
        status_category: 'active',
        last_seen: null,
        opened_at: null,
        has_children: false,
      },
    ])
    const priorRoot = process.env.BOTTEGA_TRANSCRIPT_ROOT
    process.env.BOTTEGA_TRANSCRIPT_ROOT = ''
    try {
      const opened = await composeWorkflowWithCursor(
        'explore',
        'fixture',
        'default',
        {},
        { session },
        database,
        {},
        {},
      )
      const cursor = opened.cursor!
      database
        .query(
          `UPDATE workflow_cursor
         SET workflow_key='DEV-2851',task_record_id=?,updated_at='2026-12-13T12:00:00.000Z'
         WHERE number=?`,
        )
        .run(taskRecordId, cursor.id)
      const insert = database.query(
        `INSERT INTO context_item
       (record_id,holder_kind,holder_id,slug,kind,body,source,question_number,target,created_at,updated_at)
       VALUES (?,'task',?,?,?,?,?,NULL,NULL,?,?)`,
      )
      insert.run(
        newRecordId(),
        taskRecordId,
        'stale-fact',
        'fact',
        'obsolete detail',
        'test',
        '2026-12-13T11:00:00.000Z',
        '2026-12-13T11:00:00.000Z',
      )
      insert.run(
        newRecordId(),
        taskRecordId,
        'fresh-ruling',
        'ruling',
        'Keep this ruling.',
        'q2851',
        '2026-12-13T11:00:00.000Z',
        '2026-12-13T11:00:00.000Z',
      )

      const inputs = await gatherSessionBriefInputs(openSession(session), database)
      expect(inputs.cleared).toEqual([
        expect.objectContaining({ id: 'stale-fact', reason: 'older than the current step' }),
      ])
      expect(inputs.context).toEqual([
        expect.objectContaining({ id: 'fresh-ruling', body: 'Keep this ruling.' }),
      ])
    } finally {
      installTaskRows([])
      database.close()
      if (priorRoot === undefined) delete process.env.BOTTEGA_TRANSCRIPT_ROOT
      else process.env.BOTTEGA_TRANSCRIPT_ROOT = priorRoot
    }
  },
)

test.serial(
  'session brief inputs choose the newest transcript and read only its 32 KiB tail',
  async () => {
    const database = migratedTestDatabase()
    const root = mkdtempSync(join(tmpdir(), 'session-brief-transcripts-'))
    const priorRoot = process.env.BOTTEGA_TRANSCRIPT_ROOT
    const session = 'session-with-transcripts'
    try {
      const oldDirectory = join(root, 'old')
      const newDirectory = join(root, 'new')
      mkdirSync(oldDirectory)
      mkdirSync(newDirectory)
      const oldPath = join(oldDirectory, `${session}.jsonl`)
      const newPath = join(newDirectory, `${session}.jsonl`)
      writeFileSync(oldPath, `${JSON.stringify({ sessionId: session })}\nOLD TRANSCRIPT`)
      writeFileSync(
        newPath,
        `${JSON.stringify({ sessionId: session })}\n${'x'.repeat(40_000)}LATEST TRANSCRIPT`,
      )
      utimesSync(
        oldPath,
        new Date('2026-01-01T00:00:00.000Z'),
        new Date('2026-01-01T00:00:00.000Z'),
      )
      utimesSync(
        newPath,
        new Date('2026-01-02T00:00:00.000Z'),
        new Date('2026-01-02T00:00:00.000Z'),
      )
      process.env.BOTTEGA_TRANSCRIPT_ROOT = root

      const inputs = await gatherSessionBriefInputs(openSession(session), database)
      expect(inputs.transcriptPath).toBe(newPath)
      expect(Buffer.byteLength(inputs.transcriptExcerpt!)).toBe(32 * 1024)
      expect(inputs.transcriptExcerpt).toEndWith('LATEST TRANSCRIPT')
      expect(inputs.transcriptExcerpt).not.toContain('OLD TRANSCRIPT')
      expect(inputs.transcriptExcerpt).not.toContain(`"sessionId":"${session}"`)
    } finally {
      database.close()
      rmSync(root, { recursive: true, force: true })
      if (priorRoot === undefined) delete process.env.BOTTEGA_TRANSCRIPT_ROOT
      else process.env.BOTTEGA_TRANSCRIPT_ROOT = priorRoot
    }
  },
)

test('session brief stores an ordinary validated open brief marked as written without the session', async () => {
  const open: OpenSession = {
    session: 'session-one',
    harness: 'claude-code',
    pid: 42,
    presence: {
      session: 'session-one',
      project: 'fixture',
      cwd: '/fixture',
      currentTask: 'DEV-2851',
    },
  }
  const attachmentTokens = Array.from({ length: 5 }, () => `attached-text:${newRecordId()}`)
  const inputs: SessionBriefInputs = {
    session: open,
    cursors: [
      {
        project: 'fixture',
        task: 'DEV-2851',
        workflow: 'ship-task',
        step: 3,
        stepSlug: 'implement',
        state: 'running',
        awaitedQuestion: `waiting on ${attachmentTokens[0]}`,
      },
    ],
    context: [
      {
        holder: 'task:record',
        id: 'fresh-fact',
        kind: 'fact',
        body: `current detail ${attachmentTokens[1]}`,
        source: 'test',
      },
    ],
    cleared: [
      {
        holder: 'task:record',
        id: 'old-fact',
        kind: 'fact',
        body: 'obsolete detail',
        source: 'test',
        revision: 'old-revision',
        reason: `older than the current step ${attachmentTokens[2]}`,
      },
    ],
    transcriptPath: `/durable/${attachmentTokens[3]}.jsonl`,
    transcriptExcerpt: `latest work ${attachmentTokens[4]!.toUpperCase()}`,
  }
  let writtenBody = ''
  let dispatchedJob = ''
  let dispatchedPrompt = ''
  const longSummary = `${'Recovered transcript detail. '.repeat(400)}\n\nCurrent task DEV-2851 is at ship-task step 3 implement.\n\nNEXT ACTION: finish slice 2.`
  await writeSessionBrief('session-one', {
    database: db(),
    open: () => [open],
    gather: async () => inputs,
    read: async () => null,
    dispatch: async (job, prompt) => {
      dispatchedJob = job
      dispatchedPrompt = prompt
      return 'run-one'
    },
    collect: async () => ({
      kind: 'finished',
      runs: [
        {
          requestedId: 'run-one',
          finalId: 'run-one',
          status: 'ok',
          output: longSummary,
          error: null,
          exitCode: 0,
          failureKind: null,
          ok: true,
          line: 'ok',
          attempts: [],
          observedDead: false,
        },
      ],
    }),
    write: (async (input: Parameters<typeof setDoc>[0]) => {
      writtenBody = input.body
      expect(input.delivery).toBe('demand')
      expect(Buffer.byteLength(input.body)).toBeGreaterThan(MAX_INJECT_DOC_BYTES)
      return { subject: input.subject, slug: input.slug } as never
    }) as never,
    drop: async () => [],
    now: () => '2026-12-13T12:00:00.000Z',
  })

  const parsed = resumeFrontmatter(writtenBody)
  expect(parsed?.top.written_without_session).toBe('true')
  expect(dispatchedJob).toBe('brief')
  expect(workflowTextAttachmentTokens(dispatchedPrompt)).toEqual([])
  expect(resumeWriteRefusal('dev-2851', writtenBody, parsed)).toBeNull()
  expect(writtenBody).toContain('ship-task step 3 implement')
  expect(writtenBody).toContain(
    'Stale context excluded from this brief:\n- task:record/old-fact: older than the current step',
  )
  expect(writtenBody).not.toContain('obsolete detail')
  expect(writtenBody).toContain('NEXT ACTION: finish slice 2.')
})

test('session brief uses the newest keyed cursor and registered main checkout when presence is incomplete', async () => {
  const database = migratedTestDatabase()
  const registeredPath = '/registered/fixture'
  database
    .query(
      `INSERT INTO project (record_id,name,path,stack,canon,settings)
       VALUES (?,?,?,NULL,1,'{}')`,
    )
    .run(newRecordId(), 'fixture', registeredPath)
  const open = openSession('session-cursor-address')
  open.presence = {
    session: open.session,
    project: null,
    cwd: '/stale/presence/checkout',
    currentTask: null,
  }
  const inputs: SessionBriefInputs = {
    session: open,
    cursors: [
      {
        project: 'fixture',
        task: 'DEV-1000',
        workflow: 'ship-task',
        step: 2,
        stepSlug: 'old',
        state: 'running',
        awaitedQuestion: null,
        updatedAt: '2026-12-13T11:00:00.000Z',
      },
      {
        project: 'fixture',
        task: null,
        workflow: 'explore',
        step: 1,
        stepSlug: 'start',
        state: 'running',
        awaitedQuestion: null,
        updatedAt: '2026-12-13T13:00:00.000Z',
      },
      {
        project: 'fixture',
        task: 'DEV-2851',
        workflow: 'ship-task',
        step: 3,
        stepSlug: 'implement',
        state: 'running',
        awaitedQuestion: null,
        updatedAt: '2026-12-13T12:00:00.000Z',
      },
    ],
    context: [],
    cleared: [],
    transcriptPath: '/durable/transcript.jsonl',
    transcriptExcerpt: 'latest work',
  }
  let dispatchCwd = ''
  let written: Parameters<typeof setDoc>[0] | null = null

  await writeSessionBrief(open.session, {
    database,
    open: () => [open],
    gather: async () => inputs,
    read: async () => null,
    dispatch: async (_job, _prompt, options) => {
      if (options.cwd === undefined) {
        throw new Error('expected the brief dispatch to name its checkout')
      }
      dispatchCwd = options.cwd
      return 'run-cursor-address'
    },
    collect: async () => ({
      kind: 'finished',
      runs: [
        {
          requestedId: 'run-cursor-address',
          finalId: 'run-cursor-address',
          status: 'ok',
          output: 'NEXT ACTION: continue.',
          error: null,
          exitCode: 0,
          failureKind: null,
          ok: true,
          line: 'ok',
          attempts: [],
          observedDead: false,
        },
      ],
    }),
    readTitle: async () => ({
      available: true,
      recordId: null,
      key: 'DEV-2851',
      title: 'Injected title',
      body: '',
      comments: [],
    }),
    write: (async (input: Parameters<typeof setDoc>[0]) => {
      written = input
      return { subject: input.subject, slug: input.slug } as never
    }) as never,
    drop: async () => [],
  })

  expect(dispatchCwd).toBe(registeredPath)
  expect(written).toMatchObject({
    subject: 'fixture',
    slug: 'auto-dev-2851',
    title: 'Auto brief DEV-2851: Injected title',
  })
  expect(written!.body).toContain('task: DEV-2851\nproject: fixture')
  database.close()
})

test('session brief uses the newest keyed cursor and registered main checkout when presence is incomplete and keeps an unreadable task title out of the brief title', async () => {
  const database = migratedTestDatabase()
  const registeredPath = '/registered/fixture'
  database
    .query(
      `INSERT INTO project (record_id,name,path,stack,canon,settings)
       VALUES (?,?,?,NULL,1,'{}')`,
    )
    .run(newRecordId(), 'fixture', registeredPath)
  const open = openSession('session-cursor-address')
  open.presence = {
    session: open.session,
    project: null,
    cwd: '/stale/presence/checkout',
    currentTask: null,
  }
  const inputs: SessionBriefInputs = {
    session: open,
    cursors: [
      {
        project: 'fixture',
        task: 'DEV-1000',
        workflow: 'ship-task',
        step: 2,
        stepSlug: 'old',
        state: 'running',
        awaitedQuestion: null,
        updatedAt: '2026-12-13T11:00:00.000Z',
      },
      {
        project: 'fixture',
        task: null,
        workflow: 'explore',
        step: 1,
        stepSlug: 'start',
        state: 'running',
        awaitedQuestion: null,
        updatedAt: '2026-12-13T13:00:00.000Z',
      },
      {
        project: 'fixture',
        task: 'DEV-2851',
        workflow: 'ship-task',
        step: 3,
        stepSlug: 'implement',
        state: 'running',
        awaitedQuestion: null,
        updatedAt: '2026-12-13T12:00:00.000Z',
      },
    ],
    context: [],
    cleared: [],
    transcriptPath: '/durable/transcript.jsonl',
    transcriptExcerpt: 'latest work',
  }
  let dispatchCwd = ''
  let written: Parameters<typeof setDoc>[0] | null = null

  await writeSessionBrief(open.session, {
    database,
    open: () => [open],
    gather: async () => inputs,
    read: async () => null,
    dispatch: async (_job, _prompt, options) => {
      if (options.cwd === undefined) {
        throw new Error('expected the brief dispatch to name its checkout')
      }
      dispatchCwd = options.cwd
      return 'run-cursor-address'
    },
    collect: async () => ({
      kind: 'finished',
      runs: [
        {
          requestedId: 'run-cursor-address',
          finalId: 'run-cursor-address',
          status: 'ok',
          output: 'NEXT ACTION: continue.',
          error: null,
          exitCode: 0,
          failureKind: null,
          ok: true,
          line: 'ok',
          attempts: [],
          observedDead: false,
        },
      ],
    }),
    readTitle: async () => ({ available: false, reason: 'tracker unreachable' }),
    write: (async (input: Parameters<typeof setDoc>[0]) => {
      written = input
      return { subject: input.subject, slug: input.slug } as never
    }) as never,
    drop: async () => [],
  })

  expect(dispatchCwd).toBe(registeredPath)
  expect(written).toMatchObject({
    subject: 'fixture',
    slug: 'auto-dev-2851',
    title: 'Auto brief DEV-2851',
  })
  expect(written!.body).toContain('task: DEV-2851\nproject: fixture')
  database.close()
})

test('session brief refuses an unregistered cursor project despite an incomplete presence cwd', async () => {
  const database = migratedTestDatabase()
  const open = openSession('session-unregistered-cursor-address')
  open.presence = {
    session: open.session,
    project: null,
    cwd: '/stale/presence/checkout',
    currentTask: null,
  }
  let dispatchCalls = 0

  try {
    await expect(
      writeSessionBrief(open.session, {
        database,
        open: () => [open],
        gather: async () => ({
          session: open,
          cursors: [
            {
              project: 'unregistered',
              task: 'DEV-2851',
              workflow: 'ship-task',
              step: 3,
              stepSlug: 'implement',
              state: 'running',
              awaitedQuestion: null,
              updatedAt: '2026-12-13T12:00:00.000Z',
            },
          ],
          context: [],
          cleared: [],
          transcriptPath: '/durable/transcript.jsonl',
          transcriptExcerpt: 'latest work',
        }),
        dispatch: async () => {
          dispatchCalls++
          return 'unexpected'
        },
      }),
    ).rejects.toThrow(
      `register it with ${PLATFORM_SLUG} project add <checkout> --name unregistered, then retry ${PLATFORM_SLUG} session brief ${open.session}`,
    )
    expect(dispatchCalls).toBe(0)
  } finally {
    database.close()
  }
})

test('session brief refuses incomplete presence when no open cursor has a task key', async () => {
  const open = openSession('session-keyless')
  let dispatchCalls = 0

  await expect(
    writeSessionBrief(open.session, {
      database: db(),
      open: () => [open],
      gather: async () => ({
        session: open,
        cursors: [
          {
            project: 'fixture',
            task: null,
            workflow: 'explore',
            step: 1,
            stepSlug: 'start',
            state: 'running',
            awaitedQuestion: null,
            updatedAt: '2026-12-13T12:00:00.000Z',
          },
        ],
        context: [],
        cleared: [],
        transcriptPath: '/durable/transcript.jsonl',
        transcriptExcerpt: 'latest work',
      }),
      dispatch: async () => {
        dispatchCalls++
        return 'unexpected'
      },
    }),
  ).rejects.toThrow(
    `compose a keyed workflow with ${PLATFORM_SLUG} workflow compose <workflow> --key <KEY>, then retry ${PLATFORM_SLUG} session brief ${open.session}`,
  )
  expect(dispatchCalls).toBe(0)
})

test('stale context is cleared only after the brief is stored', async () => {
  const open: OpenSession = {
    session: 'session-one',
    harness: 'claude-code',
    pid: 42,
    presence: {
      session: 'session-one',
      project: 'fixture',
      cwd: '/fixture',
      currentTask: 'DEV-2851',
    },
  }
  const inputs: SessionBriefInputs = {
    session: open,
    cursors: [],
    context: [],
    cleared: [
      {
        holder: 'session:session-one',
        id: 'stale-fact',
        kind: 'fact',
        body: 'no longer true',
        source: 'test',
        revision: 'stale-revision',
        reason: 'older than the current step',
      },
    ],
    transcriptPath: '/durable/transcript.jsonl',
    transcriptExcerpt: 'latest work',
  }
  let dropCalls = 0

  await expect(
    writeSessionBrief('session-one', {
      database: db(),
      open: () => [open],
      gather: async () => inputs,
      read: async () => null,
      dispatch: async () => 'run-one',
      collect: async () => ({
        kind: 'finished',
        runs: [
          {
            requestedId: 'run-one',
            finalId: 'run-one',
            status: 'ok',
            output: 'NEXT ACTION: continue.',
            error: null,
            exitCode: 0,
            failureKind: null,
            ok: true,
            line: 'ok',
            attempts: [],
            observedDead: false,
          },
        ],
      }),
      write: async () => {
        throw new Error('store unavailable')
      },
      drop: async () => {
        dropCalls++
        return []
      },
    }),
  ).rejects.toThrow('could not be stored: store unavailable')

  expect(dropCalls).toBe(0)

  let stored = false
  await expect(
    writeSessionBrief('session-one', {
      database: db(),
      open: () => [open],
      gather: async () => inputs,
      read: async () => null,
      dispatch: async () => 'run-two',
      collect: async () => ({
        kind: 'finished',
        runs: [
          {
            requestedId: 'run-two',
            finalId: 'run-two',
            status: 'ok',
            output: 'NEXT ACTION: continue.',
            error: null,
            exitCode: 0,
            failureKind: null,
            ok: true,
            line: 'ok',
            attempts: [],
            observedDead: false,
          },
        ],
      }),
      write: (async () => {
        stored = true
        return {} as never
      }) as never,
      drop: async () => {
        expect(stored).toBeTrue()
        throw new Error('context store unavailable')
      },
    }),
  ).rejects.toThrow(
    `clear session:session-one/stale-fact with ${PLATFORM_SLUG} agent context drop, then keep the stored brief`,
  )
  expect(stored).toBeTrue()
})

test('an existing user-approved open brief is not replaced', async () => {
  const open: OpenSession = {
    session: 'session-one',
    harness: 'claude-code',
    pid: 42,
    presence: {
      session: 'session-one',
      project: 'fixture',
      cwd: '/fixture',
      currentTask: 'DEV-2851',
    },
  }
  const inputs: SessionBriefInputs = {
    session: open,
    cursors: [],
    context: [],
    cleared: [],
    transcriptPath: '/durable/transcript.jsonl',
    transcriptExcerpt: 'latest work',
  }
  let dispatchCalls = 0
  let writeCalls = 0

  await expect(
    writeSessionBrief('session-one', {
      database: db(),
      open: () => [open],
      gather: async () => inputs,
      read: async () => ({ writtenWithoutSession: false }),
      dispatch: async () => {
        dispatchCalls++
        return 'run-one'
      },
      write: async () => {
        writeCalls++
        return {} as never
      },
    }),
  ).rejects.toThrow(
    `consume it with ${PLATFORM_SLUG} doc consume auto-dev-2851 --scope resume --subject fixture, then retry ${PLATFORM_SLUG} session brief session-one`,
  )

  expect(dispatchCalls).toBe(0)
  expect(writeCalls).toBe(0)
})

test('aborting a session brief stops its brief run and reports a retry remedy', async () => {
  const controller = new AbortController()
  const open: OpenSession = {
    session: 'session-one',
    harness: 'claude-code',
    pid: 42,
    presence: {
      session: 'session-one',
      project: 'fixture',
      cwd: '/fixture',
      currentTask: 'DEV-2851',
    },
  }
  const stopped: string[] = []
  const result = writeSessionBrief('session-one', {
    database: db(),
    open: () => [open],
    gather: async () => ({
      session: open,
      cursors: [],
      context: [],
      cleared: [],
      transcriptPath: '/durable/transcript.jsonl',
      transcriptExcerpt: 'latest work',
    }),
    read: async () => null,
    dispatch: async () => {
      controller.abort()
      return 'run-one'
    },
    collect: async () => new Promise(() => {}),
    stop: async (runId) => {
      stopped.push(runId)
    },
    signal: controller.signal,
  })

  await expect(result).rejects.toThrow(
    `retry ${PLATFORM_SLUG} session brief session-one when the machine is staying awake`,
  )
  expect(stopped).toEqual(['run-one'])
})
