import { expect, test } from 'bun:test'
import { decideRefusalOverrideFeedback } from './refusal-override-feedback-decision.ts'

const CODE = 'pull-request.triage-incomplete'

test('a user override never files, whatever the disposition', () => {
  for (const disposition of ['accepted', 'false-positive', 'disproportionate'] as const)
    expect(
      decideRefusalOverrideFeedback({ type: 'user', disposition, code: CODE, existing: null }),
    ).toEqual({ action: 'none' })
})

test('an accepted bypass never files, with or without a note', () => {
  for (const existing of [null, { number: 'N-1' }])
    expect(
      decideRefusalOverrideFeedback({
        type: 'bypass',
        disposition: 'accepted',
        code: CODE,
        existing,
      }),
    ).toEqual({ action: 'none' })
})

test('the first wrong or disproportionate bypass of a code files a note', () => {
  for (const disposition of ['false-positive', 'disproportionate'] as const)
    expect(
      decideRefusalOverrideFeedback({ type: 'bypass', disposition, code: CODE, existing: null }),
    ).toEqual({ action: 'file' })
})

test('a later one with an existing note is a sighting of that note', () => {
  expect(
    decideRefusalOverrideFeedback({
      type: 'bypass',
      disposition: 'false-positive',
      code: CODE,
      existing: { number: 'N-7' },
    }),
  ).toEqual({ action: 'sighting', note: 'N-7' })
})
