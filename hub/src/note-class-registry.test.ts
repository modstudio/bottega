import { expect, test } from 'bun:test'
import {
  derivedNoteClassVersion,
  NOTE_CLASS_REGISTRY,
  noteClassQuestionForSeed,
  selectNoteClassQuestion,
} from './note-class-registry.ts'
import { NOTE_CLASS_QUESTIONS, noteClassCodes } from './typed-question-declarations.ts'

const REGISTRY_CODES = Object.keys(NOTE_CLASS_REGISTRY).sort()
const DECLARED_VERSIONS = NOTE_CLASS_QUESTIONS.map(({ version }) => version)

const nonEmptySubsets = Array.from({ length: 2 ** REGISTRY_CODES.length - 1 }, (_, index) =>
  REGISTRY_CODES.filter((_code, bit) => (index + 1) & (1 << bit)),
)

test('every non-empty subset of registry codes yields a question, whatever the order', () => {
  for (const codes of nonEmptySubsets) {
    const forward = noteClassQuestionForSeed(codes)
    const backward = noteClassQuestionForSeed([...codes].reverse())
    expect(forward.question).not.toBeNull()
    expect(forward.question?.version).toBe(backward.question!.version)
    expect(forward.omitted).toEqual([])
  }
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
  for (const codes of nonEmptySubsets) {
    const { question } = noteClassQuestionForSeed(codes)
    const exact = selectNoteClassQuestion(codes)
    if (exact) continue
    const version = question!.version
    expect(Number.isSafeInteger(version)).toBeTrue()
    expect(version).toBeGreaterThanOrEqual(2 ** 47)
    expect(DECLARED_VERSIONS).not.toContain(version)
  }
})

test('a seed equal to a declared version returns that declared question unchanged', () => {
  for (const declared of NOTE_CLASS_QUESTIONS) {
    const result = noteClassQuestionForSeed(noteClassCodes(declared.criteria))
    expect(result.question).toBe(selectNoteClassQuestion(noteClassCodes(declared.criteria)) ?? null)
    expect(result.omitted).toEqual([])
  }
})

test('codes outside the registry are omitted and named, sorted', () => {
  const result = noteClassQuestionForSeed(['C13', 'C1', 'C11'])
  expect(result.omitted).toEqual(['C11', 'C13'])
  expect(Object.keys(result.question!.criteria).sort()).toEqual(['C1', 'none'])
  expect(noteClassQuestionForSeed(['C11']).question).toBeNull()
})

// C10 is the epic's board-delivery class; the declared C10 means lifecycle steps out of step,
// so the registry intentionally differs from the declaration for that code only.
test('registry text equals the latest declared text for every code except C10', () => {
  for (const code of REGISTRY_CODES.filter((candidate) => candidate !== 'C10')) {
    const latest = NOTE_CLASS_QUESTIONS.filter((question) => code in question.criteria).sort(
      (left, right) => right.version - left.version,
    )[0]!
    expect(NOTE_CLASS_REGISTRY[code]).toBe(latest.criteria[code]!)
  }
  const declaredC10 = NOTE_CLASS_QUESTIONS.at(-1)!.criteria.C10!
  expect(NOTE_CLASS_REGISTRY.C10).not.toBe(declaredC10)
})
