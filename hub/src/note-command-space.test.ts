import { afterEach, beforeEach, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Command } from 'commander'
import { commandSpaces, withRequestedSpace } from '../../shared/command-space.ts'
import * as session from '../../shared/record-session.ts'
import { declareFixtureProjectSpace } from '../test/fixture-project-space.ts'
import { fixtureRecordId, resetFixtureStore } from '../test/run-fixtures.ts'
import * as attribute from './attribute.ts'
import { db, writeTransaction } from './db.ts'
import * as sender from './hosted-change-sender.ts'
import * as noteService from './note.ts'
import { registerNoteCommands } from './note-cli.ts'
import * as notes from './note-client.ts'
import { NOTE_DUPLICATE_CONCURRENCY } from './note-duplicate-question.ts'
import { applyHostedStaleness } from './note-staleness-store.ts'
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

function stubNoteSpaceMemberships() {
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
  return [registry, token, client]
}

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

const hostedNote = {
  ...selected,
  id: noteId,
  projectId: otherId,
  project_name: 'workshop',
  updated_at: stamp,
  area: null,
  anchors: '[]',
  deleted_at: null,
}

test('note owner commands refuse before a write or filter their reads to the selected space', async () => {
  const memberships = stubNoteSpaceMemberships()
  const project = spyOn(attribute, 'projectOf').mockReturnValue('gamma')
  const log = spyOn(console, 'log').mockImplementation(() => {})
  const list = spyOn(notes, 'hostedListSlimNotes').mockImplementation(async (input, options) => {
    expect(options.recordSpace).toBe(otherId)
    return input.project && !input.reference
      ? { notes: [], total: 0 }
      : { notes: [selected], total: 1 }
  })
  const fullList = spyOn(notes, 'hostedListNotes').mockImplementation(async (_input, options) => {
    expect(options.recordSpace).toBe(otherId)
    return { notes: [], acknowledgements: [], cursor: '' }
  })
  const get = spyOn(notes, 'hostedGetNote').mockResolvedValue(hostedNote)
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
      'class-answers': ['--version', '1', '--project', 'workshop', '--json'],
      classify: ['--version', '1', '--project', 'workshop'],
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
    fullList.mockClear()
    for (const args of [
      ['list', '--project', 'gamma', '--json'],
      ['classify', '--version', '1', '--project', 'gamma'],
      ['classify', '--version', '1'],
      ['class-answers', '--version', '1', '--project', 'gamma', '--json'],
      ['class-answers', '--version', '1', '--json'],
    ]) {
      await expect(invoke(args, other)).rejects.toThrow(`retry with --space ${home}`)
      expect(list).not.toHaveBeenCalled()
      expect(fullList).not.toHaveBeenCalled()
    }
    for (const [verb, args] of Object.entries(reads)) await invoke([verb, ...args], other)
    expect(log).toHaveBeenCalledWith(JSON.stringify([selected]))
    expect(list).toHaveBeenCalledTimes(3)
    expect(fullList).toHaveBeenCalledTimes(2)
  } finally {
    for (const spy of [...memberships, project, log, list, fullList, get, acknowledge, set])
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

test('answering new at the duplicate prompt keeps the typed destination and project check', async () => {
  const memberships = stubNoteSpaceMemberships()
  const stdin = process.stdin
  const tty = Object.getOwnPropertyDescriptor(stdin, 'isTTY')
  Object.defineProperty(stdin, 'isTTY', { configurable: true, value: true })
  const answer = spyOn(globalThis, 'prompt').mockReturnValue('new')
  const log = spyOn(console, 'log').mockImplementation(() => {})
  const create = spyOn(noteService, 'createNote').mockImplementation(async (input, options) => {
    expect(options?.hosted).toEqual({
      recordSpace: otherId,
      namedSpace: true,
    })
    expect(() => options!.checkProject!('gamma')).toThrow(`retry with --space ${home}`)
    options!.checkProject!(input.project!)
    const note = { ...selected, anchors: [], area: null }
    return input.forceNew
      ? { note, candidates: [], outside: false }
      : { note: null as never, candidates: [{ ...selected, score: 1 }], outside: false }
  })
  try {
    await invoke(['new', 'A fixture note.', '--project', 'workshop'], other)
    expect(answer).toHaveBeenCalledTimes(1)
    expect(create.mock.calls.map(([input]) => input.forceNew)).toEqual([false, true])
    expect(log).toHaveBeenCalledWith('note workshop#1 filed; 1 sighting')
  } finally {
    for (const spy of [...memberships, answer, log, create]) spy.mockRestore()
    if (tty) Object.defineProperty(stdin, 'isTTY', tty)
    else Reflect.deleteProperty(stdin, 'isTTY')
  }
})

test('typed class-label bounds hosted lookups and resolves a repeated label once', async () => {
  const memberships = stubNoteSpaceMemberships()
  const count = NOTE_DUPLICATE_CONCURRENCY + 1
  const rows = Array.from({ length: count }, (_, index) => ({
    label: `workshop#${index + 1}`,
    text: 'Fixture',
    class: 'none',
  }))
  const numbers = new Map(rows.map(({ label }, index) => [label, index + 1]))
  let pending = 0
  let peak = 0
  const list = spyOn(notes, 'hostedListSlimNotes').mockImplementation(async (input, options) => {
    expect(options.recordSpace).toBe(otherId)
    const number = numbers.get(input.reference!)!
    pending++
    peak = Math.max(peak, pending)
    await Bun.sleep(0)
    pending--
    return {
      notes: [{ ...selected, label: input.reference!, record_id: fixtureRecordId(number), number }],
      total: 1,
    }
  })
  const ids = new Map(rows.map((_, index) => [fixtureRecordId(index + 1), index + 1]))
  const get = spyOn(notes, 'hostedGetNote').mockImplementation(async (id, options) => {
    expect(options.recordSpace).toBe(otherId)
    return { ...hostedNote, id, number: ids.get(id)! }
  })
  const file = join(directory, 'repeated-labels.json')
  try {
    writeFileSync(file, JSON.stringify([...rows, rows[0]]))
    await expect(invoke(['class-label', '--version', '1', '--file', file], other)).rejects.toThrow(
      'workshop#1: label repeats row 1',
    )
    expect(peak).toBe(NOTE_DUPLICATE_CONCURRENCY)
    expect(list).toHaveBeenCalledTimes(count)
    expect(get).toHaveBeenCalledTimes(count)
  } finally {
    for (const spy of [...memberships, list, get]) spy.mockRestore()
  }
})

test('typed note new checks a named project before resolving same-as', async () => {
  const memberships = stubNoteSpaceMemberships()
  const get = spyOn(notes, 'hostedGetNote').mockRejectedValue(
    new Error('unexpected same-as lookup'),
  )
  try {
    await expect(
      invoke(['new', 'A fixture note.', '--project', 'gamma', '--same-as', noteId], other),
    ).rejects.toThrow(`retry with --space ${home}`)
    expect(get).not.toHaveBeenCalled()
  } finally {
    for (const spy of [...memberships, get]) spy.mockRestore()
  }
})

test('typed note keep refuses a UUID owned by another space before acknowledgement', async () => {
  const memberships = stubNoteSpaceMemberships()
  const get = spyOn(notes, 'hostedGetNote').mockResolvedValue({ ...hostedNote, project: 'gamma' })
  const acknowledge = spyOn(noteService, 'acknowledgeNote').mockRejectedValue(
    new Error('unexpected acknowledgement'),
  )
  try {
    await expect(invoke(['keep', noteId], other)).rejects.toThrow(`retry with --space ${home}`)
    expect(acknowledge).not.toHaveBeenCalled()
  } finally {
    for (const spy of [...memberships, get, acknowledge]) spy.mockRestore()
  }
})

test('typed note new checks the project inferred from the working directory', async () => {
  const memberships = stubNoteSpaceMemberships()
  const project = spyOn(attribute, 'projectOf').mockReturnValue('gamma')
  const write = spyOn(notes, 'hostedCreateNote').mockRejectedValue(
    new Error('unexpected note write'),
  )
  try {
    await expect(invoke(['new', 'A fixture note.', '--new'], other)).rejects.toThrow(
      `retry with --space ${home}`,
    )
    expect(write).not.toHaveBeenCalled()
  } finally {
    for (const spy of [...memberships, project, write]) spy.mockRestore()
  }
})

test('typed note stale does not reap rows from an unselected project', async () => {
  const memberships = stubNoteSpaceMemberships()
  const list = spyOn(notes, 'hostedListNotes').mockResolvedValue({
    notes: [{ ...hostedNote, project: 'gamma', project_name: 'gamma', stale_at: stamp }],
    acknowledgements: [],
  })
  const reap = spyOn(notes, 'hostedReapNotes').mockRejectedValue(new Error('unexpected reap'))
  try {
    await invoke(['stale'], other)
    expect(reap).not.toHaveBeenCalled()
  } finally {
    for (const spy of [...memberships, list, reap]) spy.mockRestore()
  }
})

function seedMirror(id: string, number: number) {
  writeTransaction((conn) =>
    conn
      .query(`INSERT INTO note
        (record_id,number,project,text,anchors,sightings,created_at,last_seen_at)
        VALUES (?,?,'workshop','A mirrored note.','[]',1,?,?)`)
      .run(id, number, stamp, stamp),
  )
}

test('named space sends a note acknowledgement without updating its local mirror', async () => {
  seedMirror(noteId, 1)
  const get = spyOn(notes, 'hostedGetNote').mockResolvedValue(hostedNote)
  const send = spyOn(sender, 'sendHostedChanges').mockResolvedValue(undefined)
  try {
    await noteService.acknowledgeNote(noteId, 'fixture', {
      hosted: { namedSpace: true, recordSpace: otherId },
    })
    expect(get).toHaveBeenCalledWith(noteId, expect.objectContaining({ recordSpace: otherId }))
    expect(send).toHaveBeenCalledWith(
      'note workshop#1',
      expect.any(Array),
      expect.objectContaining({ recordSpace: otherId }),
    )
    expect(
      db().query('SELECT * FROM note_acknowledgement WHERE note_record_id=?').get(noteId),
    ).toBeNull()
  } finally {
    send.mockRestore()
    get.mockRestore()
  }
})

test('named space reaps in the selected space and mirrors only returned note ids', async () => {
  const untouched = fixtureRecordId(308514)
  seedMirror(noteId, 1)
  seedMirror(untouched, 2)
  const reap = spyOn(notes, 'hostedReapNotes').mockResolvedValue({
    marked: 1,
    annotated: 0,
    restored: 0,
    deleted: 0,
    staleIds: [noteId],
    annotatedIds: [],
    restoredIds: [],
    deletedIds: [],
  })
  try {
    await applyHostedStaleness(
      [noteId, untouched].map((recordId, index) => ({
        recordId,
        label: `workshop#${index + 1}`,
        project: 'workshop',
        action: 'mark',
        reason: 'Fixture reason.',
      })),
      [],
      stamp,
      stamp,
      register.projects(),
      { namedSpace: true, recordSpace: otherId },
    )
    expect(reap).toHaveBeenCalledTimes(1)
    expect(reap).toHaveBeenCalledWith(
      expect.objectContaining({
        stale: [noteId, untouched].map((recordId) => ({
          recordId,
          at: stamp,
          reason: 'Fixture reason.',
        })),
      }),
      expect.objectContaining({ recordSpace: otherId }),
    )
    const mirrored = db().query('SELECT stale_at FROM note WHERE record_id=?')
    expect(mirrored.get(noteId)).toEqual({ stale_at: stamp })
    expect(mirrored.get(untouched)).toEqual({ stale_at: null })
  } finally {
    reap.mockRestore()
  }
})
