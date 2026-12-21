import { expect, test } from 'bun:test'
import { decideProof, type Observation, proofPasses } from './proof.ts'

const remedy = 'record the evidence'
const decide = (observations: Observation[], obligations = ['a']) =>
  decideProof({ obligations, observations, remedy })

test('an empty obligation set is unproven unless a declaration owes nothing', () => {
  expect(decideProof({ obligations: [], observations: [], remedy })).toEqual({
    kind: 'unproven',
    missing: [],
    remedy,
  })
  expect(
    decideProof({ obligations: [], declaredEmptyBy: 'the step', observations: [], remedy }),
  ).toEqual({ kind: 'owed-nothing', declaredBy: 'the step' })
})

test('absent, unreadable, untimed and unobserved obligations are unproven with the remedy', () => {
  for (const state of ['absent', 'unreadable', 'untimed'] as const)
    expect(decide([{ obligation: 'a', state }])).toEqual({
      kind: 'unproven',
      missing: ['a'],
      remedy,
    })
  expect(decide([])).toEqual({ kind: 'unproven', missing: ['a'], remedy })
})

test('another witnessed observation of the same obligation proves it', () => {
  expect(
    decide([
      { obligation: 'a', state: 'untimed' },
      { obligation: 'a', state: 'witnessed' },
    ]),
  ).toEqual({ kind: 'proved' })
})

test('a contradicted observation refutes even when others are witnessed', () => {
  expect(
    decide(
      [
        { obligation: 'a', state: 'witnessed' },
        { obligation: 'b', state: 'contradicted', detail: 'stale' },
      ],
      ['a', 'b'],
    ),
  ).toEqual({ kind: 'refuted', obligation: 'b', detail: 'stale' })
  expect(decide([{ obligation: 'a', state: 'contradicted' }])).toEqual({
    kind: 'refuted',
    obligation: 'a',
    detail: 'a',
  })
})

test('observations of an undeclared obligation are ignored', () => {
  expect(decide([{ obligation: 'other', state: 'witnessed' }])).toMatchObject({ kind: 'unproven' })
  expect(decide([{ obligation: 'other', state: 'contradicted' }])).toMatchObject({
    kind: 'unproven',
  })
})

test('only proved and owed-nothing pass', () => {
  expect(proofPasses({ kind: 'proved' })).toBe(true)
  expect(proofPasses({ kind: 'owed-nothing', declaredBy: 'x' })).toBe(true)
  expect(proofPasses({ kind: 'refuted', obligation: 'a', detail: 'd' })).toBe(false)
  expect(proofPasses({ kind: 'unproven', missing: [], remedy })).toBe(false)
})
