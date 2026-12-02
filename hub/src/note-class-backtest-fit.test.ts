import { expect, test } from 'bun:test'
import {
  fitAndGateNoteClass,
  fitNoteClassCutoff,
  NOTE_CLASS_FALLBACK_CUTOFF,
  type NoteClassBacktestRow,
  noteClassUnbiasedShare,
  prediction,
  splitNoteClassRows,
} from './note-class-backtest-fit.ts'

const row = (
  recordId: string,
  label: string,
  choice: string | null,
  confidence = 0.9,
  incumbentChoice: string | null = null,
  incumbentConfidence = 0.9,
): NoteClassBacktestRow => ({
  recordId,
  label,
  candidate: choice === null ? null : { choice, confidence },
  incumbent:
    incumbentChoice === null ? null : { choice: incumbentChoice, confidence: incumbentConfidence },
})

test('the unbiased share reports classified, none, and missing included labels', () => {
  expect(noteClassUnbiasedShare(['C1', 'none'], 3, 120)).toEqual({
    labeled: 2,
    missing: 1,
    classified: 1,
    share: 0.5,
    estimatedClassified: 60,
    actionableNotes: 120,
  })
  expect(noteClassUnbiasedShare([], 0, 120)).toBeNull()
})

test('the seeded split is deterministic and stratified by label', () => {
  const rows = [
    ...Array.from({ length: 7 }, (_, index) => row(`c1-${index}`, 'C1', 'C1')),
    ...Array.from({ length: 4 }, (_, index) => row(`none-${index}`, 'none', 'none')),
  ]
  const split = splitNoteClassRows(rows, 'seed')
  expect(split.fit.filter(({ label }) => label === 'C1')).toHaveLength(3)
  expect(split.fit.filter(({ label }) => label === 'none')).toHaveLength(2)
  expect(splitNoteClassRows(rows, 'seed')).toEqual(split)
  expect(splitNoteClassRows(rows, 'other-seed')).not.toEqual(split)
})

test('cutoff fitting chooses the lowest qualifying observed confidence', () => {
  const rows = [
    row('1', 'C1', 'C1', 0.9),
    row('2', 'C1', 'C1', 0.8),
    row('3', 'C1', 'C1', 0.7),
    row('4', 'C1', 'C1', 0.6),
    row('5', 'none', 'C1', 0.5),
    row('6', 'none', 'C1', 0.4),
  ]
  expect(fitNoteClassCutoff(rows, 'C1')).toBe(0.5)
})

test('cutoff fitting falls back with too few answers or inadequate precision and holds the floor', () => {
  expect(fitNoteClassCutoff([row('1', 'C1', 'C1', 0.9)], 'C1')).toBe(NOTE_CLASS_FALLBACK_CUTOFF)
  expect(
    fitNoteClassCutoff(
      Array.from({ length: 6 }, (_, index) => row(`${index}`, 'none', 'C1', 0.9 - index / 10)),
      'C1',
    ),
  ).toBe(NOTE_CLASS_FALLBACK_CUTOFF)
  expect(
    fitNoteClassCutoff(
      [
        ...Array.from({ length: 5 }, (_, index) => row(`${index}`, 'C1', 'C1', 0.2)),
        row('wrong', 'none', 'C1', 0.1),
      ],
      'C1',
    ),
  ).toBe(0.3)
})

test('prediction returns only an in-vocabulary choice that meets its cutoff', () => {
  const classes = new Set(['C1'])
  const cutoff = (code: string): number => (code === 'C1' ? 0.8 : 0.7)

  expect(prediction(null, classes, cutoff)).toBe('none')
  expect(prediction({ choice: 'none', confidence: 1 }, classes, cutoff)).toBe('none')
  expect(prediction({ choice: 'C2', confidence: 1 }, classes, cutoff)).toBe('none')
  expect(prediction({ choice: 'C1', confidence: 0.79 }, classes, cutoff)).toBe('none')
  expect(prediction({ choice: 'C1', confidence: 0.8 }, classes, cutoff)).toBe('C1')
  expect(prediction({ choice: 'C1', confidence: 0.81 }, classes, cutoff)).toBe('C1')
})

test('the held-out report gives pass or fail and the numbers for all four checks', () => {
  const rows = Array.from({ length: 20 }, (_, index) => {
    const label = index % 2 === 0 ? 'C1' : 'none'
    return row(`note-${index + 1}`, label, label)
  })
  const report = fitAndGateNoteClass({
    rows,
    seed: 'seed',
    candidateClasses: ['C1'],
    incumbentClasses: ['C1'],
  })
  expect(report.fit + report.heldOut).toBe(20)
  expect(report.checks.overallAccuracy).toMatchObject({
    pass: true,
    candidate: { correct: 10, total: 10, rate: 1 },
  })
  expect(report.checks.noneFalsePositiveRate).toMatchObject({
    pass: true,
    candidate: { correct: 0, total: 5, rate: 0 },
  })
  expect(report.checks.incumbentDomainAgreement.candidate).toEqual({
    correct: 10,
    total: 10,
    rate: 1,
  })
  expect(report.checks.incumbentClassTruePositives).toEqual({
    pass: true,
    classes: [{ class: 'C1', candidate: 5, incumbent: 0, allowedLoss: 1 }],
  })
})

test('the gate compares against incumbent class answers and reports candidate failures', () => {
  const rows = Array.from({ length: 20 }, (_, index) => {
    const label = index % 2 === 0 ? 'C1' : 'none'
    return row(`comparison-${index + 1}`, label, label === 'C1' ? 'none' : 'C1', 0.9, label)
  })
  const report = fitAndGateNoteClass({
    rows,
    seed: 'comparison-seed',
    candidateClasses: ['C1'],
    incumbentClasses: ['C1'],
  })
  expect(report.checks.overallAccuracy).toEqual({
    pass: false,
    candidate: { correct: 0, total: 10, rate: 0 },
    incumbent: { correct: 10, total: 10, rate: 1 },
  })
  expect(report.checks.noneFalsePositiveRate).toEqual({
    pass: false,
    candidate: { correct: 5, total: 5, rate: 1 },
    incumbent: { correct: 0, total: 5, rate: 0 },
    allowedRate: 0.02,
  })
  expect(report.checks.incumbentDomainAgreement).toEqual({
    pass: false,
    candidate: { correct: 0, total: 10, rate: 0 },
    incumbent: { correct: 10, total: 10, rate: 1 },
  })
  expect(report.checks.incumbentClassTruePositives).toEqual({
    pass: false,
    classes: [{ class: 'C1', candidate: 0, incumbent: 5, allowedLoss: 1 }],
  })
})

test('the fit refuses fewer than 20 labels', () => {
  expect(() =>
    fitAndGateNoteClass({
      rows: [row('note-1', 'C1', 'C1')],
      seed: 'seed',
      candidateClasses: ['C1'],
      incumbentClasses: ['C1'],
    }),
  ).toThrow('at least 20 hand labels')
})

test('a candidate class with no fit-half positives keeps the fallback cutoff and is unvalidated', () => {
  const report = fitAndGateNoteClass({
    rows: Array.from({ length: 20 }, (_, index) => row(`note-${index + 1}`, 'C1', 'C1')),
    seed: 'seed',
    candidateClasses: ['C2', 'C1'],
    incumbentClasses: ['C1'],
  })

  expect(report.cutoffs.C2).toBe(NOTE_CLASS_FALLBACK_CUTOFF)
  expect(report.unvalidated).toEqual(['C2'])
})

test('a no-positive class can fail the gate with false positives on true-none notes', () => {
  const rows = Array.from({ length: 20 }, (_, index) => {
    const label = index % 2 === 0 ? 'C1' : 'none'
    return row(`false-positive-${index + 1}`, label, label === 'none' ? 'C2' : 'C1', 0.9, label)
  })
  const report = fitAndGateNoteClass({
    rows,
    seed: 'false-positive-seed',
    candidateClasses: ['C1', 'C2'],
    incumbentClasses: ['C1'],
  })

  expect(report.unvalidated).toEqual(['C2'])
  expect(report.checks.noneFalsePositiveRate).toEqual({
    pass: false,
    candidate: { correct: 5, total: 5, rate: 1 },
    incumbent: { correct: 0, total: 5, rate: 0 },
    allowedRate: 0.02,
  })
})
