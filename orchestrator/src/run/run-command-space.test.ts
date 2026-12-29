import { expect, test } from 'bun:test'
import { Command } from 'commander'
import { commandSpaces, withRequestedSpace } from '../../../shared/command-space.ts'
import { gitToplevel } from '../../../shared/git.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import {
  createMemoryRecordApiClient,
  installRecordApiClient,
} from '../../test/fixtures/record-api.ts'
import { addRun } from '../../test/fixtures/store.ts'
import { register as registerCleanup } from '../commands/cleanup.ts'
import { register as registerInbox } from '../commands/inbox.ts'
import { register as registerJudgment } from '../commands/judgment.ts'
import { register as registerLogic } from '../commands/logic.ts'
import { register as registerListing } from '../commands/run-listing.ts'
import { drainStdout, setRawArgv } from '../commands/support.ts'
import { db, sessionId } from '../database/db.ts'
import { upsertProject } from '../project/projects.ts'

test('run and score space cases refuse before an effect or filter the command output', async () => {
  const home = newRecordId()
  const team = newRecordId()
  const p = newRecordId()
  const q = newRecordId()
  const cwd = gitToplevel(process.cwd())!
  upsertProject({
    recordId: p,
    name: 'run-space-home',
    path: cwd,
    stack: 'bun',
    settings: { space: 'home' },
  })
  upsertProject({
    recordId: q,
    name: 'run-space-team',
    path: '/fixture/team',
    stack: 'bun',
    settings: { space: 'team' },
  })
  const add = (projectRecordId: string | null) =>
    addRun({
      agent: 'codex',
      job: 'implement',
      status: 'ok',
      session: sessionId(),
      projectRecordId,
      probe: projectRecordId === null ? 1 : 0,
    })
  const selected = add(q)
  const owned = add(p)
  const personal = add(null)
  const now = new Date().toISOString()
  const client = createMemoryRecordApiClient()
  const identity = await client.whoami()
  let membershipAvailable = true
  installRecordApiClient({
    ...client,
    async whoami() {
      if (!membershipAvailable) throw new Error('membership unavailable')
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
      if (input.read !== 'waiting') return { items: [] }
      return {
        items: [
          {
            id: 42,
            workflow_cursor_record_id: newRecordId(),
            question_record_id: newRecordId(),
            project: 'run-space-team',
            task_key: null,
            session_id: null,
            question:
              destination?.destinationSpaceId === team
                ? 'team waiting question'
                : 'home waiting question',
            workflow_slug: 'fixture',
            mode_slug: 'default',
            args: '{}',
            waiting_since: now,
          },
        ],
      }
    },
  })
  const originalWrite = process.stdout.write
  const originalExit = process.exitCode
  let output = ''
  process.stdout.write = ((value: unknown, encoding?: unknown, callback?: unknown) => {
    output += String(value)
    const done = typeof encoding === 'function' ? encoding : callback
    if (typeof done === 'function') done()
    return true
  }) as typeof process.stdout.write
  const invoke = async (space: string | undefined, argv: string[]) => {
    output = ''
    const program = new Command().exitOverride().enablePositionalOptions()
    registerLogic(program)
    registerCleanup(program)
    registerInbox(program)
    registerJudgment(program)
    registerListing(program)
    setRawArgv(argv)
    await withRequestedSpace(space, () => program.parseAsync(argv, { from: 'user' }))
    await drainStdout()
    return output
  }
  const cli = (...argv: string[]) => invoke('team', argv)
  const listCases = {
    'run list': async () => {
      const result = await cli('runs', '--json', '--limit', '1')
      expect(result).toContain(selected)
      expect(result).not.toContain(owned)
      expect(result).not.toContain(personal)
    },
    'run search': async () => {
      const save = db().query(
        "UPDATE run SET launch_key='RUN-98765',output_path='/missing-output' WHERE record_id=?",
      )
      for (const id of [selected, owned]) save.run(id)
      const result = JSON.parse(await cli('search', 'RUN-98765', '--json'))
      expect(result.unavailable_outputs).toBe(1)
    },
    'run waiting': async () => {
      const result = await cli('waiting', '--json')
      expect(result).toContain('team waiting question')
      expect(result).not.toContain('home waiting question')
    },
    'score pending': async () => {
      const result = await cli('pending')
      expect(result).toContain(selected)
      expect(result).not.toContain(owned)
      expect(result).not.toContain(personal)
    },
  }
  const targets: Record<string, string[]> = {
    'run start': ['do', 'implement', 'work', '--repo', 'run-space-home'],
    'run show': ['run', owned],
    'run result': ['result', owned],
    'run peek': ['peek', owned],
    'run diff': ['diff', owned],
    'run tell': ['tell', owned, 'message'],
    'run relay': ['relay', owned, '--note', 'reason'],
    'run continue': ['continue', owned, 'continue'],
    'run retry': ['retry', owned],
    'run finish': ['finish', owned],
    'run stop': ['stop', owned],
    'run abandon': ['abandon', owned],
    'run discard': ['discard', owned],
    'run close-out': ['close-out', owned],
    'run reconcile': ['reconcile', owned],
    'run wait': ['wait', selected, owned],
    score: ['score', selected, 'full', 'right', '--better-than', owned],
  }
  try {
    const names = Object.entries(commandSpaces)
      .filter(([path, use]) => use === 'owner' && /^(run |score(?: |$))/.test(path))
      .map(([path]) => path)
    expect(names.toSorted()).toEqual(
      [...Object.keys(listCases), ...Object.keys(targets)].toSorted(),
    )
    const before = db().query('SELECT * FROM run ORDER BY number').all()
    for (const [name, argv] of Object.entries(targets)) {
      await expect(cli(...argv), name).rejects.toThrow('retry with --space home')
      expect(db().query('SELECT * FROM run ORDER BY number').all(), name).toEqual(before)
    }
    await expect(cli('run', personal)).rejects.toThrow('retry with --space home')
    expect(await invoke('home', ['run', personal])).toContain(personal)
    for (const run of Object.values(listCases)) await run()
    membershipAvailable = false
    expect(await invoke(undefined, ['runs', '--json'])).toContain(owned)
    expect(await invoke(undefined, ['pending'])).toContain(owned)
  } finally {
    setRawArgv([])
    process.stdout.write = originalWrite
    process.exitCode = originalExit ?? 0
    installRecordApiClient(null)
  }
})
