import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { Command } from 'commander'
import { commandSpaces, withRequestedSpace } from '../../../shared/command-space.ts'
import { gitToplevel } from '../../../shared/git.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import { withDocsMcpClient } from '../../test/fixtures/docs-mcp-client.ts'
import {
  createMemoryRecordApiClient,
  installRecordApiClient,
} from '../../test/fixtures/record-api.ts'
import { addRun } from '../../test/fixtures/store.ts'
import { register as inbox } from '../commands/inbox.ts'
import { register as logic } from '../commands/logic.ts'
import { register as ruling } from '../commands/rulings.ts'
import { drainStdout } from '../commands/support.ts'
import { db, sessionId } from '../database/db.ts'
import * as notes from '../mcp/hub-notes.ts'
import { projectAt, upsertProject } from '../project/projects.ts'

let originalUrl: string | undefined
beforeEach(() => {
  originalUrl = process.env.BOTTEGA_RECORD_API_URL
  process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
})
afterEach(() => {
  if (originalUrl === undefined) delete process.env.BOTTEGA_RECORD_API_URL
  else process.env.BOTTEGA_RECORD_API_URL = originalUrl
})

test('question owner commands refuse mixed spaces before mutation and list the selected space', async () => {
  const home = newRecordId()
  const team = newRecordId()
  const cwd = gitToplevel(process.cwd())!
  const homeProject = newRecordId()
  const teamProject = newRecordId()
  upsertProject({
    recordId: homeProject,
    name: 'question-space-home',
    path: cwd,
    settings: { space: 'home' },
  })
  upsertProject({
    recordId: teamProject,
    name: 'question-space-team',
    path: '/fixture/question-team',
    settings: { space: 'team' },
  })
  expect(projectAt(cwd)?.recordId).toBe(homeProject)
  const run = addRun({
    agent: 'codex',
    job: 'implement',
    status: 'asking',
    probe: 1,
    session: sessionId(),
    projectRecordId: teamProject,
  })
  const runNumber = db()
    .query<{ number: number }, [string]>('SELECT number FROM run WHERE record_id=?')
    .get(run)!.number
  const relayRun = addRun({
    agent: 'codex',
    job: 'implement',
    status: 'asking',
    session: sessionId(),
    projectRecordId: teamProject,
  })
  const at = new Date().toISOString()
  const optional = Object.fromEntries(
    'workflow_cursor_id workflow_key project workflow_slug mode_slug session_id answer answer_basis answered_at answered_by asked_via answerer_kind answer_channel closed_at close_reason overturned_at overturned_by overturn_reason replacement filed_as filed_ref filed_record_id filed_label filed_at'
      .split(' ')
      .map((key) => [key, null]),
  )
  const rows = [home, team].map((space, n) => ({
    ...optional,
    record_id: newRecordId(),
    space_id: space,
    number: n + 21,
    run_number: runNumber,
    run_record_id: run,
    asked_at: at,
    question: n ? 'team question' : 'home question',
  }))
  const [owned, selected] = rows as [(typeof rows)[number], (typeof rows)[number]]
  const relay = { ...owned, record_id: newRecordId(), run_record_id: relayRun, number: 25 }
  const answered = {
    ...selected,
    record_id: newRecordId(),
    number: 23,
    cwd,
    answer: 'Use the project convention.',
    answered_at: at,
  }
  const closed = {
    ...owned,
    record_id: newRecordId(),
    number: 24,
    run_record_id: null,
    workflow_cursor_record_id: newRecordId(),
    workflow_cursor_number: 17,
    project_name: 'question-space-home',
    closed_at: at,
    close_reason: 'advanced-without-ruling',
  }
  const recoverable = (repo: string, projectRecordId: string) =>
    addRun({ agent: 'codex', job: 'implement', status: 'asking', repo, projectRecordId })
  const ownedRecoverable = recoverable('home-recoverable-run', homeProject)
  const selectedRecoverable = recoverable('team-recoverable-run', teamProject)
  const client = createMemoryRecordApiClient()
  const identity = await client.whoami()
  let membershipAvailable = true
  let mcpInbox = false
  const writes: string[] = []
  installRecordApiClient({
    ...client,
    async whoami() {
      if (!membershipAvailable) throw new Error('unexpected membership read')
      return {
        ...identity,
        activeSpaceId: home,
        personalSpaceId: home,
        memberships: [
          { slug: 'home', space_id: home, permission: 'write' },
          { slug: 'team', space_id: team, permission: 'write' },
        ],
      }
    },
    async readQuestions(input, destination) {
      if (input.read === 'by-id')
        return {
          items: [...rows, answered, closed, relay].filter((row) =>
            input.ids.includes(row.record_id),
          ),
        }
      if (input.read === 'for-runs')
        return { items: [...rows, relay].filter((row) => input.runIds.includes(row.run_record_id)) }
      if (input.read === 'for-run')
        return { items: [...rows, relay].filter((row) => input.runId === row.run_record_id) }
      if (input.read === 'by-number') return { items: [] }
      const matched = rows.filter((row) => row.space_id === destination?.destinationSpaceId)
      if (mcpInbox && input.read === 'waiting') return { items: [] }
      if (mcpInbox && input.read === 'inbox')
        return {
          items: matched.map((row) => ({
            ...row,
            session_id: sessionId(),
            root_status: 'asking',
            status: 'asking',
            root_record_id: run,
            root_number: runNumber,
            job: 'implement',
            agent: 'codex',
            repo: 'question-space-team',
            kind: 'text',
            recommendation: null,
            why: null,
            jev_pick: null,
            jev_confidence: null,
            jev_probabilities: null,
            jev_error: null,
          })),
        }
      if (input.read === 'inbox') {
        return {
          items: matched.map(({ run_record_id: _, ...row }) => ({
            ...row,
            cursor_record_id: newRecordId(),
            workflow_slug: 'fixture',
            mode_slug: 'default',
            project: 'team-project',
            args: '{}',
            ordinal: 0,
            step_slug: 'verify',
          })),
        }
      }
      return { items: matched }
    },
    async readMembershipQuestions(input) {
      if (mcpInbox || input.read !== 'inbox') return { items: [] }
      return {
        items: rows.map(({ run_record_id: _, ...row }) => ({
          ...row,
          cursor_record_id: newRecordId(),
          workflow_slug: 'fixture',
          mode_slug: 'default',
          project: 'team-project',
          args: '{}',
          ordinal: 0,
          step_slug: 'verify',
        })),
      }
    },
    async writeQuestion(intent) {
      writes.push(intent)
      throw new Error('unexpected mutation')
    },
  })
  const original = process.stdout.write
  let output = ''
  process.stdout.write = ((value: unknown, encoding?: unknown, callback?: unknown) => {
    output += String(value)
    const done = typeof encoding === 'function' ? encoding : callback
    if (typeof done === 'function') done()
    return true
  }) as typeof process.stdout.write
  const cli = async (argv: string[], space: string | null = 'team') => {
    output = ''
    const program = new Command().exitOverride().enablePositionalOptions()
    logic(program)
    inbox(program)
    ruling(program)
    await withRequestedSpace(space ?? undefined, () => program.parseAsync(argv, { from: 'user' }))
    await drainStdout()
    return output
  }
  const targets = {
    'question close': ['question', 'close', owned.record_id, '--reason', 'close'],
    'question ruling file': ['ruling', 'file', owned.record_id, '--as', 'doc'],
    'question ruling overturn': ['ruling', 'overturn', owned.record_id, '--because', 'correct'],
    'question answer': [
      'answer',
      `r${runNumber}`,
      `--q${selected.record_id}`,
      'first',
      `--q${owned.record_id}`,
      'second',
    ],
  }
  const lists = {
    'question inbox': ['inbox', '--all', '--json'],
    'question ruling list': ['ruling', 'list', '--json'],
  }
  try {
    const table = Object.entries(commandSpaces)
      .filter(
        ([command, use]) =>
          command.startsWith('question ') && command !== 'question stats' && use === 'owner',
      )
      .map(([command]) => command)
    expect(table.toSorted()).toEqual([...Object.keys(targets), ...Object.keys(lists)].toSorted())
    const before = db().query('SELECT * FROM run').all()
    for (const [name, argv] of Object.entries(targets)) {
      await expect(cli(argv), name).rejects.toThrow('retry with --space home')
      expect(db().query('SELECT * FROM run').all(), name).toEqual(before)
    }
    const note = spyOn(notes, 'fileNote').mockImplementation(async () => {
      throw new Error('unexpected note filing')
    })
    try {
      await expect(cli(['ruling', 'file', answered.record_id, '--as', 'canon'])).rejects.toThrow(
        'retry with --space home',
      )
      expect(note).not.toHaveBeenCalled()
    } finally {
      note.mockRestore()
    }
    const auditBefore = db().query('SELECT * FROM run_mutation_audit').all()
    await expect(cli(['relay', relayRun, '--note', 'Operator review'])).rejects.toThrow(
      'retry with --space home',
    )
    await expect(cli(['answer', relayRun, 'Unnamed ruling'])).rejects.toThrow(
      'retry with --space home',
    )
    await expect(cli(['answer', closed.record_id, 'Late ruling'])).rejects.toThrow(
      'retry with --space home',
    )
    await withDocsMcpClient(async (client) => {
      for (const [name, args] of [
        ['file_ruling', { question_id: owned.record_id, as: 'doc' }],
        ['overturn_ruling', { question_id: owned.record_id, because: 'Correct the ruling.' }],
        ['relay_question', { run_record_id: relayRun, note: 'Request operator review.' }],
        [
          'relay_question',
          {
            run_record_id: relayRun,
            question_id: relay.record_id,
            note: 'Request operator review.',
          },
        ],
        [
          'answer_questions',
          {
            run_record_id: run,
            rulings: [
              { question_id: selected.record_id, ruling: 'Accept the first answer.' },
              { question_id: owned.record_id, ruling: 'Accept the second answer.' },
            ],
          },
        ],
      ] as const) {
        const result = await client.callTool({ name, arguments: { ...args, space: 'team' } })
        expect(result.isError, name).toBe(true)
        expect(JSON.stringify(result.content), name).toContain('retry with --space home')
      }
      mcpInbox = true
      const inbox = await client.callTool({
        name: 'list_open_questions',
        arguments: { space: 'team' },
      })
      mcpInbox = false
      expect(inbox.isError, JSON.stringify(inbox.content)).not.toBe(true)
      expect(JSON.stringify(inbox.content)).toContain('team question')
      expect(JSON.stringify(inbox.content)).not.toContain('home question')
    })
    expect(db().query('SELECT * FROM run_mutation_audit').all()).toEqual(auditBefore)
    expect(db().query('SELECT * FROM run').all()).toEqual(before)
    expect(writes).toEqual([])
    for (const argv of Object.values(lists)) {
      const result = await cli(argv)
      expect(result).toContain('team question')
      expect(result).not.toContain('home question')
    }
    const unscoped = await cli(['inbox', '--all'], null)
    expect(unscoped).toContain('home-recoverable-run')
    expect(unscoped).toContain('team-recoverable-run')
    expect(db().query('SELECT * FROM run').all()).toEqual(before)
    const scoped = await cli(['inbox', '--all'])
    expect(scoped).toContain('team-recoverable-run')
    expect(scoped).not.toContain('home-recoverable-run')
    expect(
      db()
        .query('SELECT status FROM run WHERE record_id IN (?,?)')
        .all(ownedRecoverable, selectedRecoverable),
    ).toEqual([{ status: 'asking' }, { status: 'asking' }])
    membershipAvailable = false
    expect(await cli(lists['question inbox'], null)).toContain('home question')
    mcpInbox = true
    await withDocsMcpClient(async (client) => {
      const inbox = await client.callTool({ name: 'list_open_questions' })
      expect(inbox.isError, JSON.stringify(inbox.content)).not.toBe(true)
    })
  } finally {
    process.stdout.write = original
    installRecordApiClient(null)
  }
})
