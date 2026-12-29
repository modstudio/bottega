import { afterEach, beforeEach, expect, test } from 'bun:test'
import { Command } from 'commander'
import { commandSpaces, withRequestedSpace } from '../../../shared/command-space.ts'
import { newRecordId } from '../../../shared/record-id.ts'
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
  const run = addRun({
    agent: 'codex',
    job: 'implement',
    status: 'asking',
    probe: 1,
    session: sessionId(),
  })
  db()
    .query(
      "UPDATE project SET settings=json_set(settings,'$.space','team') WHERE name='run-fixture'",
    )
    .run()
  const runNumber = db()
    .query<{ number: number }, [string]>('SELECT number FROM run WHERE record_id=?')
    .get(run)!.number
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
  const client = createMemoryRecordApiClient()
  const identity = await client.whoami()
  let membershipAvailable = true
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
        return { items: rows.filter((row) => input.ids.includes(row.record_id)) }
      if (input.read === 'for-runs' || input.read === 'for-run') return { items: rows }
      if (input.read === 'by-number') return { items: [] }
      const matched = rows.filter((row) => row.space_id === destination?.destinationSpaceId)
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
      if (input.read !== 'inbox') return { items: [] }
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
    expect(writes).toEqual([])
    for (const argv of Object.values(lists)) {
      const result = await cli(argv)
      expect(result).toContain('team question')
      expect(result).not.toContain('home question')
    }
    membershipAvailable = false
    expect(await cli(lists['question inbox'], null)).toContain('home question')
  } finally {
    process.stdout.write = original
    installRecordApiClient(null)
  }
})
