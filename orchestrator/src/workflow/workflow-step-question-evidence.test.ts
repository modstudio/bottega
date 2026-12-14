import { expect, test } from 'bun:test'
import { newerUserAnswerOnOtherStep } from './workflow-step-question-evidence.ts'

const step = { ordinal: 5, slug: 'design-signoff' }
const question = (number: number, slug: string, over: Record<string, unknown> = {}) => ({
  number,
  workflow_step_ordinal: slug === 'design-signoff' ? 5 : 4,
  workflow_step_slug: slug,
  answerer_kind: 'operator',
  answered_at: `2026-01-0${number - 6000}T00:00:00.000Z`,
  overturned_at: null,
  closed_at: null,
  ...over,
})

test('names the newest user answer on another step when this step answer is stale or absent', () => {
  expect(
    newerUserAnswerOnOtherStep([question(6002, 'design-signoff'), question(6003, 'design')], step),
  ).toEqual({
    id: 6003,
    stepSlug: 'design',
  })
  expect(newerUserAnswerOnOtherStep([question(6003, 'design')], step)).toEqual({
    id: 6003,
    stepSlug: 'design',
  })
})

test('names nothing when this step answer is current, open, agent-answered, or nothing newer exists', () => {
  expect(
    newerUserAnswerOnOtherStep([question(6001, 'design'), question(6002, 'design-signoff')], step),
  ).toBeNull()
  expect(
    newerUserAnswerOnOtherStep(
      [
        question(6002, 'design-signoff', { answered_at: null, answerer_kind: null }),
        question(6003, 'design'),
      ],
      step,
    ),
  ).toBeNull()
  expect(
    newerUserAnswerOnOtherStep(
      [question(6002, 'design-signoff', { answerer_kind: 'agent' }), question(6003, 'design')],
      step,
    ),
  ).toBeNull()
  expect(
    newerUserAnswerOnOtherStep([question(6003, 'design', { answerer_kind: 'agent' })], step),
  ).toBeNull()
  expect(newerUserAnswerOnOtherStep([], step)).toBeNull()
})
