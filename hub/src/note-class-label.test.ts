import { expect, test } from 'bun:test'
import { parseNoteClassLabelRows, validateNoteClassLabels } from './note-class-label.ts'

test('parses only arrays whose rows have the blind file string fields', () => {
  expect(parseNoteClassLabelRows({})).toEqual({
    kind: 'invalid-shape',
    problems: ['the top-level value is not an array'],
  })
  expect(
    parseNoteClassLabelRows([
      { label: 'workshop#1', text: 'one', class: 'C1' },
      { label: 'workshop#2', text: 2, class: '' },
      null,
    ]),
  ).toEqual({
    kind: 'invalid-shape',
    problems: ['row 2 has non-string text', 'row 3 is not an object'],
  })
})

test('returns every bad row and no outcomes when labels, codes, or uniqueness are invalid', () => {
  expect(
    validateNoteClassLabels(
      [
        { label: 'workshop#1', text: 'one', class: 'C404' },
        { label: 'workshop#404', text: 'missing', class: 'C1' },
        { label: 'workshop#1', text: 'duplicate', class: '' },
      ],
      new Set(['C1', 'none']),
      new Map([['workshop#1', 'record-one']]),
    ),
  ).toEqual({
    kind: 'invalid',
    badRows: [
      { label: 'workshop#1', reason: "class 'C404' is not declared" },
      { label: 'workshop#404', reason: 'label names no note' },
      { label: 'workshop#1', reason: 'label repeats row 1' },
    ],
  })
})

test('returns filled outcomes and counts empty classes', () => {
  expect(
    validateNoteClassLabels(
      [
        { label: 'workshop#1', text: 'one', class: 'C1' },
        { label: 'workshop#2', text: 'two', class: '' },
        { label: 'workshop#3', text: 'three', class: 'none' },
        { label: 'workshop#404', text: 'missing', class: '' },
      ],
      new Set(['C1', 'none']),
      new Map([
        ['workshop#1', 'record-one'],
        ['workshop#2', 'record-two'],
        ['workshop#3', 'record-three'],
      ]),
    ),
  ).toEqual({
    kind: 'valid',
    outcomes: [
      { subjectRef: 'record-one', labelChoice: 'C1' },
      { subjectRef: 'record-three', labelChoice: 'none' },
    ],
    skipped: 2,
  })
})
