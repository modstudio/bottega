import { afterEach, expect, spyOn, test } from 'bun:test'
import {
  type FeedbackFacts,
  type FeedbackNotePort,
  fileRefusalOverrideFeedback,
} from './refusal-override-feedback.ts'

const facts = (over: Partial<FeedbackFacts> = {}): FeedbackFacts => ({
  code: 'pull-request.triage-incomplete',
  type: 'bypass',
  disposition: 'false-positive',
  reason: 'the tier asks for more\nlenses than the change needs',
  subject: { kind: 'branch', id: 'fixture:DEV-1@tip' },
  session: 'session-1',
  ...over,
})

/** A note port that holds the notes filed into it, as the hub would, and counts what it was asked. */
function notes() {
  const filed: { text: string; project: string; same_as?: string; new?: boolean }[] = []
  const port: FeedbackNotePort = {
    list: async () => filed.map((note, index) => ({ label: `N-${index + 1}`, text: note.text })),
    file: async (input) => {
      filed.push(input)
    },
  }
  return { filed, port }
}

afterEach(() => spyOn(process.stderr, 'write').mockRestore())

test('the first wrong bypass files one note and the second adds a sighting to it', async () => {
  const { filed, port } = notes()
  await fileRefusalOverrideFeedback(facts(), process.cwd(), port)
  expect(filed).toHaveLength(1)
  expect(filed[0]).toMatchObject({ new: true })
  expect(filed[0]!.text).toBe(
    'Refusal pull-request.triage-incomplete is bypassed as false-positive by agents\n\nSession session-1. Not established: whether the check is wrong or the change is the exception.\n```\nthe tier asks for more lenses than the change needs\nsubject branch:fixture:DEV-1@tip\n```',
  )
  await fileRefusalOverrideFeedback(
    facts({ disposition: 'disproportionate', subject: { kind: 'branch', id: 'other' } }),
    process.cwd(),
    port,
  )
  expect(filed).toHaveLength(2)
  expect(filed[1]).toMatchObject({ same_as: 'N-1' })
  expect(filed[1]).not.toHaveProperty('new')
})

test('an accepted bypass and a user override file nothing and never read the notes', async () => {
  const { filed, port } = notes()
  let reads = 0
  const counting: FeedbackNotePort = {
    ...port,
    list: async (...args) => {
      reads += 1
      return port.list(...args)
    },
  }
  await fileRefusalOverrideFeedback(facts({ disposition: 'accepted' }), process.cwd(), counting)
  await fileRefusalOverrideFeedback(facts({ type: 'user' }), process.cwd(), counting)
  expect(filed).toEqual([])
  expect(reads).toBe(0)
})

test('a note of another code does not make this code a sighting', async () => {
  const { filed, port } = notes()
  await fileRefusalOverrideFeedback(facts({ code: 'other.code' }), process.cwd(), port)
  await fileRefusalOverrideFeedback(facts(), process.cwd(), port)
  expect(filed.map((note) => note.new)).toEqual([true, true])
})

test('a failing note port prints one stderr line and does not throw', async () => {
  const written: string[] = []
  spyOn(process.stderr, 'write').mockImplementation(((text: string) => {
    written.push(String(text))
    return true
  }) as never)
  const failing: FeedbackNotePort = {
    list: async () => {
      throw new Error('hub unreachable\nsecond line')
    },
    file: async () => undefined,
  }
  await fileRefusalOverrideFeedback(facts(), process.cwd(), failing)
  expect(written).toHaveLength(1)
  expect(written[0]).toMatch(
    /^override feedback not filed: hub unreachable; file it with \S+ note new --project \S+\n$/,
  )
})
