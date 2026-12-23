import { expect, test } from 'bun:test'
import { derivedNoteClassVersion, noteClassQuestionForSeed } from './note-class-registry.ts'
import { NOTE_CLASS_QUESTIONS } from './typed-question-declarations.ts'

const DECLARED_VERSIONS = NOTE_CLASS_QUESTIONS.map(({ version }) => version)
const seed = [
  { code: 'C2', definition: 'two' },
  { code: 'C1', definition: 'one' },
]

test('the question holds exactly the seed definitions plus none, whatever the order', () => {
  const forward = noteClassQuestionForSeed(seed)!
  const backward = noteClassQuestionForSeed([...seed].reverse())!
  expect(forward.criteria.C1).toBe('one')
  expect(forward.criteria.C2).toBe('two')
  expect(Object.keys(forward.criteria).sort()).toEqual(['C1', 'C2', 'none'])
  expect(forward.version).toBe(backward.version)
  expect(forward.instructions).not.toContain('developer tool')
  expect(forward.instructions).toContain("project's software")
  expect(forward.criteria.none).toBe('The note is not an instance of any class above.')
})

test('an empty seed has no question', () => {
  expect(noteClassQuestionForSeed([])).toBeNull()
})

test('a changed definition changes the version and identical criteria keep it', () => {
  const criteria = { C1: 'one', C2: 'two', none: 'none' }
  expect(derivedNoteClassVersion({ none: 'none', C2: 'two', C1: 'one' })).toBe(
    derivedNoteClassVersion(criteria),
  )
  expect(derivedNoteClassVersion({ ...criteria, C2: 'two, changed' })).not.toBe(
    derivedNoteClassVersion(criteria),
  )
})

test('a derived version is a positive safe integer that is never a declared version', () => {
  const version = noteClassQuestionForSeed(seed)!.version
  expect(Number.isSafeInteger(version)).toBeTrue()
  expect(version).toBeGreaterThanOrEqual(2 ** 47)
  expect(DECLARED_VERSIONS).not.toContain(version)
})
