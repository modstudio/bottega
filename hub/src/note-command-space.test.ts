import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Command } from 'commander'
import { commandSpaces, withRequestedSpace } from '../../shared/command-space.ts'
import * as session from '../../shared/record-session.ts'
import { declareFixtureProjectSpace } from '../test/fixture-project-space.ts'
import { resetFixtureStore } from '../test/run-fixtures.ts'
import * as attribute from './attribute.ts'
import * as noteService from './note.ts'
import { registerNoteCommands } from './note-cli.ts'
import * as notes from './note-client.ts'
import * as register from './projects.ts'
import * as record from './record-client.ts'

const home = 'declared-gamma-space'
const other = 'note-cli-other'
const homeId = '01990000-0000-7000-8000-000000308511'
const otherId = '01990000-0000-7000-8000-000000308512'
const noteId = '01990000-0000-7000-8000-000000308513'
declareFixtureProjectSpace('workshop', other)
let directory: string
let hostedUrl: string | undefined
let thread: string | undefined

beforeEach(() => {
  resetFixtureStore()
  directory = mkdtempSync(join(tmpdir(), 'note-command-space-'))
  hostedUrl = process.env.BOTTEGA_HOSTED_URL
  thread = process.env.CODEX_THREAD_ID
  process.env.BOTTEGA_HOSTED_URL = 'https://hub.example.test'
  process.env.CODEX_THREAD_ID = 'fixture'
})
afterEach(() => {
  rmSync(directory, { recursive: true, force: true })
  if (hostedUrl === undefined) delete process.env.BOTTEGA_HOSTED_URL
  else process.env.BOTTEGA_HOSTED_URL = hostedUrl
  if (thread === undefined) delete process.env.CODEX_THREAD_ID
  else process.env.CODEX_THREAD_ID = thread
})

async function invoke(args: string[], space?: string) {
  const program = new Command().exitOverride()
  registerNoteCommands(program)
  await withRequestedSpace(space, () => program.parseAsync(['note', ...args], { from: 'user' }))
}

test('note owner commands refuse before a write or filter their reads to the selected space', async () => {
  const registry = spyOn(register, 'everyRegisteredProject').mockImplementation(register.projects)
  const token = spyOn(session, 'readRecordSessionTokenAsync').mockResolvedValue('fixture')
  const createRecordClient = record.createRecordClient
  const client = spyOn(record, 'createRecordClient').mockImplementation((options) => ({
    ...createRecordClient(options),
    whoami: async () => ({
      user: { id: 'test' },
      activeSpaceId: homeId,
      personalSpaceId: homeId,
      memberships: [
        { space_id: homeId, slug: home, permission: 'write' },
        { space_id: otherId, slug: other, permission: 'write' },
      ],
    }),
  }))
  const log = spyOn(console, 'log').mockImplementation(() => {})
  const stamp = '2026-12-01T10:00:00.000Z'
  const selected = {
    record_id: noteId,
    number: 1,
    label: 'workshop#1',
    project: 'workshop',
    text: 'The fixture note.',
    sightings: 1,
    created_at: stamp,
    last_seen_at: stamp,
    stale_at: null,
    stale_reason: null,
    promoted_task: null,
  }
  const list = spyOn(notes, 'hostedListSlimNotes').mockImplementation(async (_input, options) => {
    expect(options.recordSpace).toBe(otherId)
    return { notes: [selected], total: 1 }
  })
  const fullList = spyOn(notes, 'hostedListNotes').mockImplementation(async (_input, options) => {
    expect(options.recordSpace).toBe(otherId)
    return { notes: [], acknowledgements: [], cursor: '' }
  })
  const get = spyOn(notes, 'hostedGetNote').mockResolvedValue({
    ...selected,
    id: noteId,
    projectId: otherId,
    project_name: 'workshop',
    updated_at: stamp,
    area: null,
    anchors: '[]',
    deleted_at: null,
    promoted_task_record_id: null,
  } as Awaited<ReturnType<typeof notes.hostedGetNote>>)
  const acknowledge = spyOn(noteService, 'acknowledgeNote').mockImplementation(async () => {
    throw new Error('unexpected acknowledgement')
  })
  const set = spyOn(notes, 'hostedCreateNote').mockImplementation(async () => {
    throw new Error('unexpected hosted write')
  })
  try {
    const file = join(directory, 'labels.json')
    writeFileSync(file, JSON.stringify([{ label: 'gamma#1', text: 'fixture', class: 'none' }]))
    const refusals: Record<string, string[]> = {
      'class-label': ['--version', '1', '--file', file],
      classes: ['--project', 'gamma'],
      distinct: ['gamma#1', 'workshop#1'],
      drop: ['gamma#1', '--reason', 'fixture'],
      evaluate: ['--project', 'gamma'],
      keep: ['gamma#1'],
      new: ['Fixture note.', '--project', 'gamma', '--same-as', 'gamma#1'],
      promote: ['gamma#1', '--task', 'GAM-1'],
      relink: ['gamma#1', '--task', 'GAM-1', '--reason', 'fixture'],
      same: ['gamma#1', 'workshop#1'],
    }
    const reads: Record<string, string[]> = {
      'class-answers': ['--version', '1', '--project', 'gamma', '--json'],
      classify: ['--version', '1', '--project', 'gamma'],
      list: ['--json'],
      stale: [],
    }
    expect(Object.keys({ ...refusals, ...reads }).sort()).toEqual(
      Object.entries(commandSpaces)
        .filter(([verb, usage]) => verb.startsWith('note ') && usage === 'owner')
        .map(([verb]) => verb.slice(5))
        .sort(),
    )
    for (const [verb, args] of Object.entries(refusals))
      await expect(invoke([verb, ...args], other)).rejects.toThrow(`retry with --space ${home}`)
    await expect(invoke(['keep', 'workshop#1', 'gamma#1'], other)).rejects.toThrow(
      `retry with --space ${home}`,
    )
    expect(acknowledge).not.toHaveBeenCalled()
    expect(set).not.toHaveBeenCalled()
    list.mockClear()
    for (const [verb, args] of Object.entries(reads)) await invoke([verb, ...args], other)
    expect(log).toHaveBeenCalledWith(JSON.stringify([selected]))
    expect(list).toHaveBeenCalledTimes(1)
    expect(fullList).toHaveBeenCalledTimes(2)
  } finally {
    for (const spy of [registry, token, client, log, list, fullList, get, acknowledge, set])
      spy.mockRestore()
  }
})

test('outside note new and list require omitting space and reach intake without it', async () => {
  const ref = 'outside-fixture'
  const project = spyOn(attribute, 'projectOf').mockReturnValue('gamma')
  const post = spyOn(notes, 'hostedCreateOutsideNote').mockResolvedValue({
    id: noteId,
    number: 1,
    project: ref,
  })
  const list = spyOn(notes, 'hostedListOutsideNotes').mockResolvedValue([])
  const log = spyOn(console, 'log').mockImplementation(() => {})
  try {
    const commands = [
      ['new', 'The note reports a fixture issue.', '--new', '--project', ref, '--json'],
      ['list', '--project', ref, '--json'],
    ]
    for (const command of commands)
      await expect(invoke(command, other)).rejects.toThrow('not a member of; retry without --space')
    expect(post).not.toHaveBeenCalled()
    expect(list).not.toHaveBeenCalled()
    for (const command of commands) await invoke(command)
    expect(post).toHaveBeenCalledTimes(1)
    expect(list).toHaveBeenCalledTimes(1)
  } finally {
    for (const spy of [project, post, list, log]) spy.mockRestore()
  }
})
