import { expect, test } from 'bun:test'
import { db } from '../database/db.ts'
import { resumeFrontmatter } from '../doc/doc-resume-frontmatter.ts'
import { resumeWriteRefusal } from '../doc/doc-resume-write.ts'
import type { setDoc } from '../doc/docs.ts'
import type { ObservedHarnessSessionPublication } from '../harness-session/harness-session-decision.ts'
import {
  type OpenSession,
  openSessionsFromFacts,
  type SessionBriefInputs,
  writeSessionBrief,
} from './session-brief.ts'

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
        awaitedQuestion: null,
      },
    ],
    context: [],
    cleared: [
      {
        holder: 'task:record',
        id: 'old-fact',
        kind: 'fact',
        body: 'obsolete detail',
        source: 'test',
        reason: 'older than the current step',
      },
    ],
    transcriptPath: '/durable/transcript.jsonl',
    transcriptExcerpt: 'latest work',
  }
  let writtenBody = ''
  await writeSessionBrief('session-one', {
    database: db(),
    open: () => [open],
    gather: async () => inputs,
    dispatch: async () => 'run-one',
    collect: async () => ({
      kind: 'finished',
      runs: [
        {
          requestedId: 'run-one',
          finalId: 'run-one',
          status: 'ok',
          output:
            'Current task DEV-2851 is at ship-task step 3 implement.\n\nCleared stale context: old-fact.\n\nNEXT ACTION: finish slice 2.',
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
      return { subject: input.subject, slug: input.slug } as never
    }) as never,
    now: () => '2026-12-13T12:00:00.000Z',
  })

  const parsed = resumeFrontmatter(writtenBody)
  expect(parsed?.top.written_without_session).toBe('true')
  expect(resumeWriteRefusal('dev-2851', writtenBody, parsed)).toBeNull()
  expect(writtenBody).toContain('ship-task step 3 implement')
  expect(writtenBody).toContain(
    'Cleared stale context before this brief:\n- task:record/old-fact: older than the current step',
  )
  expect(writtenBody).not.toContain('obsolete detail')
  expect(writtenBody).toContain('NEXT ACTION: finish slice 2.')
})
