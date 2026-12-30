import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { commandSpaces, withRequestedSpace } from '../../shared/command-space.ts'
import * as session from '../../shared/record-session.ts'
import { declareFixtureProjectSpace } from '../test/fixture-project-space.ts'
import { resetFixtureStore } from '../test/run-fixtures.ts'
import * as attribution from './attribute.ts'
import { createHubProgram } from './cli-program.ts'
import { db, writeTransaction } from './db.ts'
import type { HostedDocument, HostedTask } from './hosted-tasks.ts'
import * as register from './projects.ts'
import * as record from './record-client.ts'
import * as taskClient from './task-client.ts'

const home = 'declared-gamma-space'
const other = 'task-cli-other'
const homeId = '01990000-0000-7000-8000-000000308501'
const otherId = '01990000-0000-7000-8000-000000308502'
const cached = '01990000-0000-7000-8000-000000308503'
const uncached = '01990000-0000-7000-8000-000000308504'

declareFixtureProjectSpace('workshop', other)
let directory: string
let hostedUrl: string | undefined
beforeEach(() => {
  resetFixtureStore()
  directory = mkdtempSync(join(tmpdir(), 'task-command-space-'))
  hostedUrl = process.env.BOTTEGA_HOSTED_URL
  process.env.BOTTEGA_HOSTED_URL = 'https://hub.example.test'
})
afterEach(() => {
  rmSync(directory, { recursive: true, force: true })
  if (hostedUrl === undefined) delete process.env.BOTTEGA_HOSTED_URL
  else process.env.BOTTEGA_HOSTED_URL = hostedUrl
})

async function invoke(argv: string[], space?: string) {
  const program = createHubProgram()
  await withRequestedSpace(space, () => program.parseAsync(argv, { from: 'user' }))
}

function stubTaskSpaceMemberships(onRead = () => {}) {
  const registry = spyOn(register, 'everyRegisteredProject').mockImplementation(register.projects)
  const token = spyOn(session, 'readRecordSessionTokenAsync').mockResolvedValue('fixture')
  const createRecordClient = record.createRecordClient
  const client = spyOn(record, 'createRecordClient').mockImplementation((options) => ({
    ...createRecordClient(options),
    whoami: async () => {
      onRead()
      return {
        user: { id: 'test' },
        activeSpaceId: homeId,
        personalSpaceId: homeId,
        memberships: [
          { space_id: homeId, slug: home, permission: 'write' },
          { space_id: otherId, slug: other, permission: 'write' },
        ],
      }
    },
  }))
  return [registry, token, client]
}

test('task owner commands refuse before writing or filter their lists to the requested space', async () => {
  let reads = 0
  const membershipSpies = stubTaskSpaceMemberships(() => reads++)
  const log = spyOn(console, 'log').mockImplementation(() => {})
  const project = spyOn(attribution, 'projectOf').mockReturnValue('gamma')
  const taskList = spyOn(taskClient, 'hostedListTasks').mockImplementation(async (options) => {
    expect(options?.recordSpace).toBe(otherId)
    const tasks = [
      { key: 'GAM-1', project: 'gamma', projectId: homeId, id: cached, title: 'Other project' },
      {
        key: 'LOC-1',
        project: 'workshop',
        projectId: otherId,
        id: uncached,
        title: 'Selected project',
      },
    ] as HostedTask[]
    return { tasks, cursor: '', more: false }
  })
  const documents = spyOn(taskClient, 'hostedListDocuments').mockImplementation(async (options) => {
    expect(options.recordSpace).toBe(otherId)
    return [
      {
        id: cached,
        project_name: 'gamma',
        task_key: 'GAM-1',
        number: 1,
        title: 'Other',
        body: 'other',
      },
      {
        id: uncached,
        project_name: 'workshop',
        task_key: 'LOC-1',
        number: 1,
        title: 'Selected',
        body: 'selected',
      },
    ] as HostedDocument[]
  })
  const noWrite = spyOn(taskClient, 'hostedCreateTask').mockImplementation(async () => {
    throw new Error('unexpected task write')
  })
  try {
    const cases: Record<string, string[]> = {
      'task close': ['GAM-1'],
      'task comment': ['GAM-1', 'Fixture comment.'],
      'task comment-delete': ['GAM-1', cached],
      'task comment-edit': ['GAM-1', cached, 'Fixture comment.'],
      'task doc list': ['GAM-1'],
      'task doc new': ['GAM-1', '--title', 'Fixture issue'],
      'task doc put': ['GAM-1', '--role', 'plan', '--body', 'fixture'],
      'task doc rm': ['GAM-1/1'],
      'task doc set': ['GAM-1/1', '--title', 'Changed'],
      'task doc show': ['GAM-1/1'],
      'task doc versions': ['GAM-1/1'],
      'task import': ['/unused'],
      'task new': ['--project', 'gamma', '--title', 'Fixture task'],
      'task set': ['GAM-1', '--title', 'Changed'],
      'task show': ['GAM-1', '--fresh'],
    }
    const lists: Record<string, string[]> = {
      'task duplicates': ['--project', 'workshop', '--title', 'fixture', '--json'],
      'task list': ['--json'],
      'task shape': ['--json'],
      'task doc shape': ['--json'],
      'task recent': [],
      'task doc export': [join(directory, 'export')],
    }
    expect(Object.keys({ ...cases, ...lists }).sort()).toEqual(
      Object.entries(commandSpaces)
        .filter(([verb, usage]) => verb.startsWith('task ') && usage === 'owner')
        .map(([verb]) => verb)
        .sort(),
    )
    for (const [verb, flags] of Object.entries(cases))
      await expect(invoke([...verb.split(' '), ...flags], other)).rejects.toThrow(
        `retry with --space ${home}`,
      )
    for (const [verb, flags] of Object.entries({
      'task duplicates': ['--title', 'fixture', '--json'],
      'task list': ['--json'],
      'task shape': ['--json'],
      'task doc shape': ['--json'],
    })) {
      await expect(
        invoke([...verb.split(' '), '--project', 'gamma', ...flags], other),
      ).rejects.toThrow(`retry with --space ${home}`)
      expect(taskList).not.toHaveBeenCalled()
      expect(documents).not.toHaveBeenCalled()
    }
    expect(noWrite).not.toHaveBeenCalled()

    writeTransaction((conn) => {
      conn.exec(`INSERT INTO interval (record_id,project,project_record_id,source,start_at,end_at,ref)
        VALUES ('${cached}','gamma','${homeId}','claude',datetime('now','-9 minutes'),datetime('now','-4 minutes'),'gamma:recent'),
        ('${uncached}','workshop','${otherId}','claude',datetime('now','-3 minutes'),datetime('now','-2 minutes'),'workshop:recent')`)
    })
    const before = reads
    for (const [verb, flags] of Object.entries(lists)) {
      await invoke([...(verb === 'task recent' ? ['tasks'] : verb.split(' ')), ...flags], other)
    }
    // `task shape` reads twice: its tasks, and the documents that may hold requirements.
    expect(reads - before).toBe(Object.keys(lists).length + 1)
    const listOutput = log.mock.calls
      .map(([line]) => String(line))
      .find((line) => line.startsWith('[{"record_id":'))
    expect(JSON.parse(listOutput ?? 'null')).toMatchObject([{ key: 'LOC-1', project: 'workshop' }])
    expect(JSON.parse(listOutput ?? 'null')).toHaveLength(1)
    expect(taskList.mock.calls).toHaveLength(3)
    expect(documents.mock.calls).toHaveLength(3)
    expect(readdirSync(join(directory, 'export'))).toEqual([`LOC-1-1-${uncached}.json`])
    const recentOutput = log.mock.calls.map(([line]) => String(line))
    expect(
      recentOutput.some((line) => line.startsWith('workshop') && line.includes('(untracked)')),
    ).toBe(true)
    expect(
      recentOutput.some((line) => line.startsWith('gamma') && line.includes('(untracked)')),
    ).toBe(false)
    expect(recentOutput.find((line) => line.includes('Estate engaged time'))).toContain('1m')

    await expect(invoke(['task', 'doc', 'rm', uncached], other)).rejects.toThrow(
      'use the label <KEY>/<n>',
    )
    writeTransaction((conn) => {
      conn.exec(`INSERT INTO task (record_id,key,project,title,status,status_category,source,first_seen,last_seen)
        VALUES ('${homeId}','GAM-1','gamma','Cached task','open','open','local','2026-01-01','2026-01-01')`)
      conn.exec(`INSERT INTO task_document (record_id,task_record_id,task_key,number,title,body,version,created_at,updated_at)
        VALUES ('${cached}','${homeId}','GAM-1',1,'Cached document','fixture','v1','2026-01-01','2026-01-01')`)
    })
    await expect(invoke(['task', 'doc', 'rm', cached], other)).rejects.toThrow(
      `retry with --space ${home}`,
    )
    expect(db().query('SELECT record_id FROM task_document WHERE record_id=?').get(cached)).toEqual(
      {
        record_id: cached,
      },
    )
    const withSpace = reads
    await expect(invoke(['task', 'new', '--project', 'gamma', '--title', ''])).rejects.toThrow(
      '--title is required',
    )
    expect(reads).toBe(withSpace)
  } finally {
    for (const spy of [...membershipSpies, log, project, taskList, documents, noWrite])
      spy.mockRestore()
  }
})

test.each([
  { verb: 'new', flags: ['--project', 'gamma', '--title', 'Fixture task'] },
  { verb: 'set', flags: ['GAM-1'] },
])('typed task $verb checks the parent against the hosted record', async ({ verb, flags }) => {
  const memberships = stubTaskSpaceMemberships()
  const get = spyOn(taskClient, 'hostedGetTask').mockImplementation(async (key) => {
    if (key === 'GAM-2') throw new Error('fixture hosted parent refusal')
    return {
      task: {
        key,
        id: cached,
        project: 'gamma',
        source: 'local',
        status_category: 'open',
      } as HostedTask,
      comments: [],
      documents: [],
    }
  })
  try {
    const body = join(directory, 'task.md')
    writeFileSync(
      body,
      '## Objective\n\nExercise the parent check.\n\n## Acceptance criteria\n\n- [ ] Verify the parent.\n',
    )
    const bodyFlags = verb === 'new' ? ['--body-file', body] : []
    await expect(
      invoke(['task', verb, ...flags, ...bodyFlags, '--parent', 'GAM-2'], home),
    ).rejects.toThrow('fixture hosted parent refusal')
    expect(get.mock.calls.find(([key]) => key === 'GAM-2')?.[1]?.recordSpace).toBe(homeId)
  } finally {
    for (const spy of [...memberships, get]) spy.mockRestore()
  }
})
