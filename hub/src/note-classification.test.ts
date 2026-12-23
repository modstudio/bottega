import { expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { PLATFORM_SLUG } from '../../shared/brand.ts'
import { noteClassQuestionForSeed } from './note-class-registry.ts'
import {
  classDefinitionFromBody,
  classSeedUnavailable,
  readLiveSeedClasses,
  runNoteClassPass,
  seedClassesFromTasks,
} from './note-classification.ts'
import type { CuratorNote } from './note-curation-decisions.ts'
import type { TaskRow } from './task-row.ts'

const task = (code: string, body = 'definition', project = PLATFORM_SLUG): TaskRow => ({
  record_id: code,
  external_id: null,
  key: `DEV-${code.slice(1)}`,
  project,
  title: `Class ${code}: Class ${code}`,
  status: 'open',
  status_category: 'open',
  parent_key: 'DEV-2079',
  parent_record_id: 'parent',
  body,
  assignee: null,
  opened_at: null,
  closed_at: null,
  updated_at: null,
  source: 'local',
  first_seen: '2026-01-01',
  last_seen: '2026-01-01',
  next_document_number: 1,
  retired_reason: null,
})
const note: CuratorNote = {
  record_id: 'note-1',
  label: `${PLATFORM_SLUG}#1`,
  project: PLATFORM_SLUG,
  text: 'note',
  sightings: 1,
  created_at: '2026-01-01',
}

const nonePass = {
  credential: async () => ({ available: true as const }),
}

test('the asked question carries the seed definitions and a derived version', async () => {
  const seed = seedClassesFromTasks(['C1', 'C10'].map((code) => task(code, `Body of ${code}`)))
  let asked: { version: number; criteria: Readonly<Record<string, string>> } | null = null
  const result = await runNoteClassPass([note], seed, {
    ...nonePass,
    ask: async ({ question }) => {
      asked = { version: question.version, criteria: question.criteria as Record<string, string> }
      return { answer: { choice: 'C10', confidence: 0.9, probabilities: {} }, reused: false }
    },
  })
  expect(result.ran).toBeTrue()
  expect(asked!.version).toBeGreaterThanOrEqual(2 ** 47)
  expect(asked!.criteria.C1).toBe('Body of C1')
  expect(asked!.criteria.C10).toBe('Body of C10')
  expect(result.proposals).toHaveLength(1)
  expect(result.status).toContain(`note_class v${asked!.version}`)
})

test('an empty seed skips Jev and names the remedy', async () => {
  const result = await runNoteClassPass([note], [])
  expect(result.ran).toBeFalse()
  expect(result.remaining).toEqual([note])
  expect(result.status).toContain('skipped')
  expect(result.status).toContain('class epic')
})

test('a definition is the first paragraph of the body, capped, else the name', () => {
  expect(classDefinitionFromBody('First line.\nStill first.\n\nSecond.', 'Name')).toBe(
    'First line.\nStill first.',
  )
  expect(classDefinitionFromBody('x'.repeat(900), 'Name')).toHaveLength(600)
  expect(classDefinitionFromBody('  \n ', 'Name')).toBe('Name')
  expect(classDefinitionFromBody(null, 'Name')).toBe('Name')
})

test('a project with its own epic key yields its own seed from task bodies and never reads another key', async () => {
  const asked: string[] = []
  const result = await readLiveSeedClasses('segnavia', {
    classEpic: (project) => (project === 'segnavia' ? 'SEG-7' : null),
    children: async (project, epic) => {
      asked.push(`${project}:${epic}`)
      return [task('C2', 'Beta body.\n\nMore.', 'segnavia'), task('C1', 'Alpha body.', 'segnavia')]
    },
  })
  expect(asked).toEqual(['segnavia:SEG-7'])
  expect(result.unavailable).toBeNull()
  expect(result.classes).toEqual([
    { code: 'C1', name: 'Class C1', definition: 'Alpha body.' },
    { code: 'C2', name: 'Class C2', definition: 'Beta body.' },
  ])
})

test('a project with no class epic setting yields no seed and the remedy', async () => {
  let read = false
  const result = await readLiveSeedClasses('segnavia', {
    classEpic: () => null,
    children: async () => {
      read = true
      return []
    },
  })
  expect(read).toBeFalse()
  expect(result.classes).toEqual([])
  expect(result.unavailable).toBe(classSeedUnavailable('segnavia'))
  expect(result.unavailable).toBe(
    `Class seed unavailable: project segnavia has no notes.classEpic; set it with ${PLATFORM_SLUG} project set segnavia --settings '{"notes":{"classEpic":"<KEY>"}}'`,
  )
})

test('a configured epic with no open class child yields no seed and names the class task remedy', async () => {
  const result = await readLiveSeedClasses('segnavia', {
    classEpic: () => 'SEG-7',
    children: async () => [],
  })
  expect(result.classes).toEqual([])
  expect(result.unavailable).toBe(
    'Class seed unavailable: epic SEG-7 holds no open task titled "Class C<n>: <name>"; file the project\'s classes under it',
  )
})

test('no production hub source holds a literal class epic key', () => {
  const offenders = readdirSync(new URL('.', import.meta.url), { recursive: true })
    .map(String)
    .filter((file) => file.endsWith('.ts') && !file.endsWith('.test.ts'))
    .filter((file) => readFileSync(new URL(file, import.meta.url), 'utf8').includes('DEV-2079'))
  expect(offenders).toEqual([])
})

test('only a confident seed choice keeps a note off curator pages', async () => {
  const seed = seedClassesFromTasks(
    ['C1', 'C2', 'C4', 'C5', 'C6', 'C7', 'C9'].map((code) => task(code)),
  )
  for (const [answer, assigned] of [
    [{ choice: 'C1', confidence: 0.9, probabilities: {} }, true],
    [{ choice: 'C1', confidence: 0.7, probabilities: {} }, false],
    [{ choice: 'none', confidence: 0.99, probabilities: {} }, false],
  ] as const) {
    const result = await runNoteClassPass([note], seed, {
      credential: async () => ({ available: true }),
      ask: async () => ({ answer, reused: false }),
    })
    expect(result.proposals.length === 1).toBe(assigned)
    expect(result.remaining.length === 0).toBe(assigned)
  }
})

test('class accept policy defaults to 0.8 and overrides only its version and code', async () => {
  const seed = seedClassesFromTasks(
    ['C1', 'C2', 'C4', 'C5', 'C6', 'C7', 'C9'].map((code) => task(code)),
  )
  const classify = (
    choice: 'C1' | 'C2',
    confidence: number,
    acceptPolicy?: Record<number, Record<string, number>>,
  ) =>
    runNoteClassPass([note], seed, {
      credential: async () => ({ available: true }),
      ask: async () => ({ answer: { choice, confidence, probabilities: {} }, reused: false }),
      acceptPolicy,
    })

  expect((await classify('C1', 0.79)).proposals).toHaveLength(0)
  expect((await classify('C1', 0.8)).proposals).toHaveLength(1)
  const policy = { [noteClassQuestionForSeed(seed)!.version]: { C1: 0.6 } }
  expect((await classify('C1', 0.65, policy)).proposals).toHaveLength(1)
  expect((await classify('C2', 0.65, policy)).proposals).toHaveLength(0)
})

test('missing credential asks and records nothing and sends every note to curation', async () => {
  const seed = seedClassesFromTasks(
    ['C1', 'C2', 'C4', 'C5', 'C6', 'C7', 'C9'].map((code) => task(code)),
  )
  let asks = 0
  const result = await runNoteClassPass([note], seed, {
    credential: async () => ({
      available: false,
      reason: 'Jev class pass obtained no answers: missing',
    }),
    ask: async () => {
      asks++
      return null
    },
  })
  expect({ asks, remaining: result.remaining.length, status: result.status }).toEqual({
    asks: 0,
    remaining: 1,
    status: 'Jev class pass obtained no answers: missing',
  })
})
