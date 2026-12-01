import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../shared/brand.ts'
import {
  drawNoteClassSample,
  type NoteClassAnswer,
  noteClassSampleJson,
} from './note-classification-draw.ts'

const answer = (number: number, choice: string, confidence: number): NoteClassAnswer => ({
  record_id: `01990000-0000-7000-8000-${String(number).padStart(12, '0')}`,
  label: `workshop#${number}`,
  text: `note ${number}`,
  version: 3,
  choice,
  confidence,
})

const answers = [
  answer(1, 'C1', 0.1),
  answer(2, 'C1', 0.3),
  answer(3, 'C1', 0.5),
  answer(4, 'C1', 0.7),
  answer(5, 'C1', 0.9),
  answer(6, 'C2', 0.4),
  answer(7, 'C2', 0.8),
  answer(8, 'none', 0.6),
  answer(9, 'none', 0.7),
  answer(10, 'none', 0.8),
  answer(11, 'none', 0.9),
]

test('the seeded draw is byte-stable, seed-ordered, and hides answers from the blind file', () => {
  const options = { version: 3, seed: '2686', perClass: 3, none: 2, include: ['workshop#11'] }
  const first = noteClassSampleJson(drawNoteClassSample(answers, options))
  const again = noteClassSampleJson(drawNoteClassSample(answers, options))
  const other = noteClassSampleJson(
    drawNoteClassSample(answers, { ...options, seed: 'another-seed' }),
  )
  expect(again).toEqual(first)
  expect(other.blind).not.toBe(first.blind)
  const blind = JSON.parse(first.blind) as Record<string, unknown>[]
  expect(blind.every((row) => Object.keys(row).sort().join(',') === 'class,label,text')).toBeTrue()
  expect(blind.every((row) => row.class === '')).toBeTrue()
})

test('the draw honors class and none caps, keeps small classes, and includes labels once', () => {
  const sample = drawNoteClassSample(answers, {
    version: 3,
    seed: '2686',
    perClass: 3,
    none: 2,
    include: ['workshop#1', 'workshop#10', 'workshop#10'],
  })
  expect(sample.key.filter(({ stratum }) => stratum === 'C1')).toHaveLength(3)
  expect(sample.key.filter(({ stratum }) => stratum === 'C2')).toHaveLength(2)
  expect(sample.key.filter(({ stratum }) => stratum === 'none')).toHaveLength(2)
  expect(sample.key.filter(({ stratum }) => stratum === 'include')).toHaveLength(2)
  expect(sample.key.filter(({ label }) => label === 'workshop#1')).toHaveLength(1)
  expect(sample.key.filter(({ label }) => label === 'workshop#10')).toHaveLength(1)
  expect(sample.blind.map(({ label }) => label).sort()).toEqual(
    sample.key.map(({ label }) => label).sort(),
  )
})

test('the draw refuses every included label without a current answer', () => {
  expect(() =>
    drawNoteClassSample(answers, {
      version: 3,
      seed: '2686',
      perClass: 3,
      none: 2,
      include: ['workshop#404', 'workshop#1', 'workshop#405', 'workshop#404'],
    }),
  ).toThrow(
    `cannot include labels without current note_class v3 answers: workshop#404, workshop#405; run ${PLATFORM_SLUG} note classify --version 3 first`,
  )
})
