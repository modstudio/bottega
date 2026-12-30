import { expect, test } from 'bun:test'
import { tmpdir } from 'node:os'
import { Command } from 'commander'
import { commandSpaces, withRequestedSpace } from '../../../shared/command-space.ts'
import { gitToplevel } from '../../../shared/git.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import {
  createMemoryRecordApiClient,
  installRecordApiClient,
} from '../../test/fixtures/record-api.ts'
import { addOpenCursorWorktree } from '../../test/fixtures/workflow.ts'
import { db } from '../database/db.ts'
import { projectAt, upsertProject } from '../project/projects.ts'
import { register } from './context.ts'
import { drainStdout } from './support.ts'

test('context commands reject mismatched holders and scope session reads to the selected space', async () => {
  const home = newRecordId()
  const team = newRecordId()
  const cwd = gitToplevel(process.cwd())!
  const teamProject = newRecordId()
  upsertProject({
    recordId: teamProject,
    name: 'context-team',
    path: cwd,
    settings: { keyPrefixes: ['CTXTEAM'], space: 'team' },
  })
  upsertProject({
    recordId: newRecordId(),
    name: 'context-home',
    path: '/fixture/context-home',
    settings: { keyPrefixes: ['CTXHOME'], space: 'home' },
  })
  expect(projectAt(cwd)?.recordId).toBe(teamProject)
  const session = newRecordId()
  const fixture = createMemoryRecordApiClient()
  const identity = await fixture.whoami()
  const requests: unknown[] = []
  let membershipReads = 0
  const originalUrl = process.env.BOTTEGA_RECORD_API_URL
  process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
  installRecordApiClient({
    ...fixture,
    async whoami() {
      membershipReads++
      return {
        ...identity,
        activeSpaceId: home,
        personalSpaceId: home,
        memberships: [
          { space_id: home, slug: 'home', permission: 'write' },
          { space_id: team, slug: 'team', permission: 'write' },
        ],
      }
    },
    async readQuestions(input, destination) {
      requests.push([input.read, destination?.destinationSpaceId])
      return { items: [] }
    },
    async listContextItems(holders, destination) {
      requests.push([holders, destination.destinationSpaceId])
      return []
    },
    async upsertContextItem() {
      throw new Error('unexpected context write')
    },
    async deleteContextItem() {
      throw new Error('unexpected context delete')
    },
  })
  const run = (space: string | undefined, ...args: string[]) => {
    const program = new Command().exitOverride()
    register(program)
    return withRequestedSpace(space, () =>
      program.parseAsync(['context', ...args], { from: 'user' }),
    )
  }
  const cases: Record<string, string[]> = {
    'agent context clear': ['clear', '--task', 'CTXTEAM-1'],
    'agent context set': [
      'set',
      '--session',
      session,
      '--kind',
      'fact',
      '--source',
      'fixture',
      '--id',
      'fact',
      'fixture fact',
    ],
    'agent context drop': ['drop', '--session', session, '--id', 'fact'],
    'agent context show': ['show', '--session', session, '--json'],
  }
  try {
    const declared = Object.keys(commandSpaces).filter(
      (path) => path.startsWith('agent context ') && commandSpaces[path] === 'owner',
    )
    expect(declared.toSorted()).toEqual(Object.keys(cases).toSorted())
    for (const [path, args] of Object.entries(cases)) {
      await expect(run('home', ...args), path).rejects.toThrow('retry with --space team')
      expect(requests, path).toEqual([])
    }
    await expect(run('team', 'show', '--task', 'CTXHOME-1')).rejects.toThrow(
      'retry with --space home',
    )
    expect(requests).toEqual([])
    await run('team', ...cases['agent context show']!)
    expect(requests).toEqual([
      ['open-for-session', team],
      [[`session:${session}`], team],
    ])
    const originalCwd = process.cwd()
    try {
      process.chdir(tmpdir())
      expect(projectAt(process.cwd())).toBeNull()
      await expect(run('team', ...cases['agent context show']!)).rejects.toThrow(
        'retry with --space home',
      )
    } finally {
      process.chdir(originalCwd)
    }

    delete process.env.BOTTEGA_RECORD_API_URL
    const cursorNumber = addOpenCursorWorktree(db(), { project: 'context-home', worktree: cwd })
    const cursor = db()
      .query<{ record_id: string }, [number]>(
        'SELECT record_id FROM workflow_cursor WHERE number=?',
      )
      .get(cursorNumber)!.record_id
    await expect(run('team', 'show', '--cursor', cursor)).rejects.toThrow('retry with --space home')
    const before = membershipReads
    await run(undefined, 'show', '--cursor', cursor)
    expect(membershipReads).toBe(before)
  } finally {
    await drainStdout()
    installRecordApiClient(null)
    if (originalUrl === undefined) delete process.env.BOTTEGA_RECORD_API_URL
    else process.env.BOTTEGA_RECORD_API_URL = originalUrl
  }
})
