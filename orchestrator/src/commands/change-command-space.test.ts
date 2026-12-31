import { expect, spyOn, test } from 'bun:test'
import { Command } from 'commander'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { commandSpaces, withRequestedSpace } from '../../../shared/command-space.ts'
import { gitToplevel } from '../../../shared/git.ts'
import type { LifecycleFlowPosition } from '../../../shared/lifecycle-contract.ts'
import { newRecordId } from '../../../shared/record-id.ts'
import {
  git,
  gitRepository,
  removeGitRepository,
} from '../../test/fixtures/offline-branch-landing.ts'
import {
  createMemoryRecordApiClient,
  installRecordApiClient,
} from '../../test/fixtures/record-api.ts'
import { installTaskListReaders } from '../../test/fixtures/task-reader.ts'
import { db } from '../database/db.ts'
import {
  checkChangeSelection,
  checkedChangeTaskProject,
} from '../lifecycle/change-command-space.ts'
import { projectAt, upsertProject } from '../project/projects.ts'
import { machineId } from '../record/machine-identity.ts'
import { RecordApiRequestError, recordApiClient } from '../record/record-api-client.ts'
import { localLifecycleClient } from '../record/record-lifecycle-local.ts'
import { registerChangeCommands } from './change.ts'
import { drainStdout } from './support.ts'

const missingChangeId = '01990000-0000-7000-8000-000000000002'
const missingChangeMessage = `no change ${missingChangeId} in the readable spaces; use ${PLATFORM_SLUG} change show <task-key> to verify its id`

test('change commands compare project ownership before acting and read a non-active project', async () => {
  const home = newRecordId()
  const team = newRecordId()
  const homeProject = newRecordId()
  const teamProject = newRecordId()
  const changeId = newRecordId()
  const teamChangeId = newRecordId()
  const teamKey = 'CHTEAM-1'
  const cwd = gitToplevel(process.cwd())!
  upsertProject({
    recordId: homeProject,
    name: 'change-home',
    path: cwd,
    settings: { keyPrefixes: ['CHHOME'], space: 'home' },
  })
  upsertProject({
    recordId: teamProject,
    name: 'change-team',
    path: '/fixture/change-team',
    settings: { keyPrefixes: ['CHTEAM'], space: 'team' },
  })
  expect(projectAt(cwd)?.recordId).toBe(homeProject)
  const fixture = createMemoryRecordApiClient()
  const identity = await fixture.whoami()
  const reads: unknown[] = []
  let membershipReads = 0
  installRecordApiClient({
    ...fixture,
    async whoami() {
      membershipReads++
      return {
        ...identity,
        activeSpaceId: home,
        memberships: [
          { space_id: home, slug: 'home', permission: 'write' },
          { space_id: team, slug: 'team', permission: 'write' },
        ],
      }
    },
    async getLifecycleChange(id, destination) {
      if (id === changeId && destination.destinationSpaceId === home)
        return { id, projectId: homeProject } as LifecycleFlowPosition['change']
      if (id === teamChangeId && destination.destinationSpaceId === team)
        return {
          id,
          projectId: teamProject,
          taskKey: null,
          number: 19,
          kind: null,
          currentStage: 'explore',
          attempt: 1,
          mode: 'default',
        } as LifecycleFlowPosition['change']
      throw new RecordApiRequestError('lifecycle change not found', 'refused', 404)
    },
    async listLifecycleAttempts() {
      return { items: [], nextCursor: null }
    },
    async listLifecycleResources() {
      return { items: [], nextCursor: null }
    },
    async listLifecycleChanges(input, destination) {
      reads.push([input.projectId, destination.destinationSpaceId])
      return { items: [], nextCursor: null }
    },
  })
  const run = (space: string, ...args: string[]) => {
    const program = new Command().exitOverride()
    registerChangeCommands(program)
    return withRequestedSpace(space, () =>
      program.parseAsync(['change', ...args], { from: 'user' }),
    )
  }
  const cases: Record<string, string[]> = {
    'change close': ['close', 'CHHOME-1'],
    'change reconcile': ['reconcile', 'CHHOME-1'],
    'change show': ['show', 'CHHOME-1'],
    'change resume': ['resume', 'CHHOME-1'],
    'change list': ['list', '--project', 'change-home'],
  }
  const prior = process.env.BOTTEGA_RECORD_API_URL
  process.env.BOTTEGA_RECORD_API_URL = 'https://record.example.test'
  try {
    const declared = Object.keys(commandSpaces).filter(
      (path) => path.startsWith('change ') && commandSpaces[path] === 'owner',
    )
    expect(declared.toSorted()).toEqual(Object.keys(cases).toSorted())
    for (const [path, args] of Object.entries(cases)) {
      await expect(run('team', ...args), path).rejects.toThrow('retry with --space home')
      expect(reads, path).toEqual([])
    }
    await expect(run('team', 'reconcile', changeId)).rejects.toThrow('retry with --space home')
    await expect(run('home', 'reconcile', teamChangeId)).rejects.toThrow('retry with --space team')
    for (const verb of ['close', 'reconcile']) {
      await expect(run('team', verb)).rejects.toThrow('name a change or leave --space out')
    }
    await expect(run('home', 'show', teamChangeId)).rejects.toThrow('retry with --space team')
    await run('team', 'show', teamChangeId)
    await expect(run('team', 'show', missingChangeId)).rejects.toMatchObject({
      message: missingChangeMessage,
    })
    await run('team', 'show', teamKey)
    await expect(run('team', 'resume', teamKey)).rejects.toThrow(
      `no open change is recorded for ${teamKey}`,
    )
    await run('team', 'list', '--project', 'change-team')
    expect(reads).toEqual([
      [teamProject, team],
      [teamProject, team],
      [teamProject, team],
    ])
    const before = membershipReads
    await withRequestedSpace(undefined, async () => {
      expect(await checkedChangeTaskProject(teamKey)).toBeUndefined()
      expect(await checkChangeSelection('close', teamKey)).toBeUndefined()
    })
    expect(membershipReads).toBe(before)
  } finally {
    await drainStdout()
    installRecordApiClient(null)
    if (prior === undefined) delete process.env.BOTTEGA_RECORD_API_URL
    else process.env.BOTTEGA_RECORD_API_URL = prior
  }
})

test('change list and show read the local store and refuse an explicit space', async () => {
  const projectId = newRecordId()
  const name = 'local-change-fixture'
  upsertProject({ recordId: projectId, name, path: '/fixture/local-change' })
  const change = await localLifecycleClient(db(true)).openLifecycleChange(
    { projectId, taskKey: 'LOCAL-1', mode: 'default' },
    { destinationSpaceId: '' },
  )
  const run = (...args: string[]) => {
    const program = new Command().exitOverride()
    registerChangeCommands(program)
    return program.parseAsync(['change', ...args], { from: 'user' })
  }
  const output: string[] = []
  const stdout = spyOn(process.stdout, 'write').mockImplementation(((
    value: unknown,
    done: () => void,
  ) => {
    output.push(String(value))
    done?.()
    return true
  }) as typeof process.stdout.write)
  try {
    await run('list', '--project', name, '--json')
    await drainStdout()
    expect(output.splice(0).join('')).toContain(change.id)
    await run('show', change.id, '--json')
    await drainStdout()
    expect(output.join('')).toContain('LOCAL-1')
    await expect(run('show', missingChangeId)).rejects.toMatchObject({
      message: missingChangeMessage,
    })
    const priorClient = recordApiClient()
    installRecordApiClient(null)
    try {
      await expect(withRequestedSpace('home', () => run('show', change.id))).rejects.toThrow(
        'retry without --space',
      )
    } finally {
      installRecordApiClient(priorClient)
    }
  } finally {
    stdout.mockRestore()
  }
})

test('change reconcile and close finish using only the local lifecycle store', async () => {
  const projectId = newRecordId()
  const project = 'local-lifecycle-commands'
  const taskKey = 'LOCFLOW-1'
  const repository = gitRepository(project)
  const branch = 'LOCFLOW-1-work'
  git(repository, 'branch', branch)
  git(repository, 'update-ref', 'refs/remotes/origin/main', git(repository, 'rev-parse', 'HEAD'))
  const caller = 'local-lifecycle-caller'
  const oldSession = process.env.CLAUDE_CODE_SESSION_ID
  const oldExitCode = process.exitCode
  process.env.CLAUDE_CODE_SESSION_ID = caller
  const priorClient = recordApiClient()
  const hostedCall = () => {
    throw new Error('local commands must not call the hosted record')
  }
  const hostedCalls: string[] = []
  installRecordApiClient(
    new Proxy(priorClient, {
      get: (_client, key) => () => {
        hostedCalls.push(String(key))
        return hostedCall()
      },
    }),
  )
  const tasks = async () => [
    {
      key: taskKey,
      record_id: newRecordId(),
      project,
      status: 'done',
      status_category: 'done',
      title: null,
      parent_key: null,
      source: 'local',
      last_seen: null,
      body: null,
      opened_at: null,
    },
  ]
  const restoreTasks = installTaskListReaders({
    list: async () => hostedCall(),
    listLocal: tasks,
  })
  try {
    upsertProject({
      recordId: projectId,
      name: project,
      path: repository,
      settings: { keyPrefixes: ['LOCFLOW'], trunk: 'main' },
    })
    const client = localLifecycleClient(db(true))
    const destination = { destinationSpaceId: '' }
    const change = await client.openLifecycleChange(
      { projectId, taskKey, mode: 'default' },
      destination,
    )
    const machine = machineId()
    const lease = await client.takeLifecycleLease(
      change.id,
      { session: caller, machine, ttlSeconds: 60 },
      destination,
    )
    await client.writeLifecycleResourceIntent(
      change.id,
      {
        session: caller,
        machine,
        epoch: lease.epoch,
        kind: 'tree',
        path: `${repository}-missing-tree`,
        branch,
        desired: 'released',
        observed: 'present',
      },
      destination,
    )
    const run = (...args: string[]) => {
      const program = new Command().exitOverride()
      registerChangeCommands(program)
      return program.parseAsync(['change', ...args], { from: 'user' })
    }

    await run('reconcile', change.id)
    expect(
      (await client.listLifecycleResources({ changeId: change.id }, destination)).items,
    ).toEqual([expect.objectContaining({ observed: 'absent', observedAt: expect.any(String) })])
    await run('close', taskKey)
    expect(await client.getLifecycleChange(change.id, destination)).toMatchObject({
      outcome: 'done',
    })
    expect(hostedCalls).toEqual([])
  } finally {
    await drainStdout()
    process.exitCode = oldExitCode
    restoreTasks()
    installRecordApiClient(priorClient)
    if (oldSession === undefined) delete process.env.CLAUDE_CODE_SESSION_ID
    else process.env.CLAUDE_CODE_SESSION_ID = oldSession
    removeGitRepository(repository)
  }
})
