import { expect, spyOn, test } from 'bun:test'
import { Command } from 'commander'
import { commandSpaces, withRequestedSpace } from '../../../shared/command-space.ts'
import { gitAt, gitToplevel } from '../../../shared/git.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import {
  createMemoryRecordApiClient,
  installRecordApiClient,
} from '../../test/fixtures/record-api.ts'
import { addRun, score } from '../../test/fixtures/store.ts'
import * as modelHost from '../agent/model-host.ts'
import { register as registerCleanup } from '../commands/cleanup.ts'
import { register as registerInbox } from '../commands/inbox.ts'
import { register as registerJudgment } from '../commands/judgment.ts'
import { register as registerLogic } from '../commands/logic.ts'
import { register as registerListing } from '../commands/run-listing.ts'
import { drainStdout, setRawArgv } from '../commands/support.ts'
import { db, sessionId } from '../database/db.ts'
import { projectAt, upsertProject } from '../project/projects.ts'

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
    registerLogic(program, {
      continueCommandDependencies: {
        async admitKeyedTurn() {
          return { binding: undefined, warning: null }
        },
        async continueRun() {
          return { childId: selected, job: 'implement', reported: false }
        },
        async reportContinuedRun(id) {
          process.stdout.write(`continued as ${id}\n`)
        },
        recordKeyedTurnOverride() {},
      },
    })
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
      const before = db().query('SELECT * FROM run ORDER BY number').all()
      await expect(cli('runs', '--id', owned, '--json')).rejects.toThrow('retry with --space home')
      expect(db().query('SELECT * FROM run ORDER BY number').all()).toEqual(before)
    },
    'run search': async () => {
      const save = db().query(
        "UPDATE run SET launch_key='RUN-98765',output_path='/missing-output' WHERE record_id=?",
      )
      for (const id of [selected, owned]) save.run(id)
      const result = JSON.parse(await cli('search', 'RUN-98765', '--json'))
      expect(result.unavailable_outputs).toBe(1)
      const term = 'space-filter search fixture'
      for (const [project, run, label, number] of [
        [p, owned, 'home', 81],
        [q, selected, 'team', 82],
      ] as const) {
        score(run, 'full', 'right')
        db()
          .query('UPDATE score SET note=? WHERE run_record_id=?')
          .run(`${term} ${label} score`, run)
        const review = newRecordId()
        const lens = newRecordId()
        db()
          .query(
            'INSERT INTO review (record_id,number,recorded_at,project_record_id) VALUES (?,?,?,?)',
          )
          .run(review, number, now, project)
        db()
          .query(`INSERT INTO review_lens
          (record_id,review_record_id,run_record_id,lens,agent,standards_read,files_covered,commands_run,could_not_verify)
          VALUES (?,?,?,'correctness','codex','[]','[]','[]','[]')`)
          .run(lens, review, run)
        db()
          .query(`INSERT INTO review_finding
          (record_id,review_record_id,review_lens_record_id,ordinal,severity,location,evidence,proposed_correction)
          VALUES (?,?,?,1,'low','fixture.ts',?,'correct fixture')`)
          .run(newRecordId(), review, lens, `${term} ${label} finding`)
      }
      const evidence = () =>
        ['run', 'score', 'review', 'review_finding'].map((table) =>
          db().query(`SELECT * FROM ${table} ORDER BY record_id`).all(),
        )
      const before = evidence()
      const unscoped = await invoke(undefined, ['search', term, '--json'])
      expect(unscoped).toContain('home score')
      expect(unscoped).toContain('home finding')
      const scoped = await cli('search', term, '--json')
      expect(scoped).toContain('team score')
      expect(scoped).toContain('team finding')
      expect(scoped).not.toContain('home score')
      expect(scoped).not.toContain('home finding')
      expect(evidence()).toEqual(before)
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
    expect(projectAt(cwd)?.recordId).toBe(p)
    const worktrees = () => gitAt(cwd, ['worktree', 'list', '--porcelain']).stdout
    const beforeWorktrees = worktrees()
    const health = spyOn(modelHost, 'ensureLocalHealth').mockResolvedValue({
      ok: true,
      detail: 'fixture',
    })
    const spawn = spyOn(Bun, 'spawn').mockImplementation(() => {
      throw new Error('unexpected dispatch process')
    })
    try {
      await expect(cli('do', 'implement', 'work')).rejects.toThrow('retry with --space home')
      expect(db().query('SELECT * FROM run ORDER BY number').all()).toEqual(before)
      expect(worktrees()).toBe(beforeWorktrees)
      await expect(
        cli('do', 'implement', 'work', '--repo', 'run-space-team', '--cwd', cwd),
      ).rejects.toThrow(
        '--repo names project run-space-team, but --cwd is inside project run-space-home',
      )
      expect(db().query('SELECT * FROM run ORDER BY number').all()).toEqual(before)
      expect(worktrees()).toBe(beforeWorktrees)
      expect(spawn).not.toHaveBeenCalled()
    } finally {
      spawn.mockRestore()
      health.mockRestore()
    }
    await expect(cli('run', personal)).rejects.toThrow('retry with --space home')
    expect(await invoke('home', ['run', personal])).toContain(personal)
    await listCases['run list']()
    await listCases['run waiting']()
    await listCases['score pending']()
    membershipAvailable = false
    expect(await invoke(undefined, ['runs', '--json'])).toContain(owned)
    expect(await invoke(undefined, ['pending'])).toContain(owned)
    membershipAvailable = true
    await listCases['run search']()
    const makePairRun = (projectRecordId: string, specSha: string) => {
      const id = addRun({
        agent: 'codex',
        job: 'implement',
        session: sessionId(),
        projectRecordId,
        specSha,
      })
      score(id, 'full', 'right')
      return id
    }
    const homePair = [makePairRun(p, 'home-pair'), makePairRun(p, 'home-pair')]
    const teamPair = [makePairRun(q, 'team-pair'), makePairRun(q, 'team-pair')]
    const homeOlder = makePairRun(p, 'home-older-pair')
    makePairRun(q, 'home-older-pair')
    makePairRun(q, 'home-newer-pair')
    const homeNewer = makePairRun(p, 'home-newer-pair')
    const scores = () => db().query('SELECT * FROM score ORDER BY record_id').all()
    const scoresBefore = scores()
    const unscopedPairs = await invoke(undefined, ['pending'])
    expect(unscopedPairs).toContain('await comparison')
    expect(unscopedPairs).toContain(homePair[1]!)
    const pairs = await cli('pending')
    expect(pairs).toContain('1 scored pair await comparison')
    expect(pairs).toContain(teamPair[1]!)
    expect(pairs).not.toContain(homePair[1]!)
    expect(pairs).not.toContain(homeNewer)
    const homeOlderNumber = db()
      .query<{ number: number }, [string]>('SELECT number FROM run WHERE record_id=?')
      .get(homeOlder)!.number
    expect(pairs).not.toContain(`pair: run ${homeOlderNumber} (`)
    expect(scores()).toEqual(scoresBefore)

    const chain = add(q)
    const turn = (projectRecordId: string, turn: number, status: string) =>
      addRun({ agent: 'codex', job: 'implement', parent: chain, projectRecordId, turn, status })
    const foreignAsking = turn(p, 2, 'asking')
    const selectedAsking = turn(q, 3, 'asking')
    turn(q, 4, 'ok')
    const readTurn = (id: string) => db().query('SELECT * FROM run WHERE record_id=?').get(id)
    const foreignBefore = readTurn(foreignAsking)
    expect(await cli('continue', chain, 'Continue the work')).toContain(`continued as ${selected}`)
    expect(readTurn(foreignAsking)).toEqual(foreignBefore)
    expect(readTurn(selectedAsking)).not.toMatchObject({ status: 'asking' })
  } finally {
    setRawArgv([])
    process.stdout.write = originalWrite
    process.exitCode = originalExit ?? 0
    installRecordApiClient(null)
  }
})
