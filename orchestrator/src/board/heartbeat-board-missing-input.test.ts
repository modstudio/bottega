import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { decideProof, type Observation } from '../../../shared/proof.ts'

type MissingInputCase = {
  name: string
  input: 'absent' | 'unreadable' | 'present-empty' | 'present-nonempty'
  observation: 'empty' | 'unknown' | 'requests'
  proof: 'owed-nothing' | 'unproven' | 'proved'
  roots: number
}

const cases: MissingInputCase[] = JSON.parse(
  readFileSync(join(import.meta.dir, '../../test/fixtures/board-missing-input.json'), 'utf8'),
)

const OBLIGATION = 'board read'

/** The proof the heartbeat's board read owes for one input state. */
function proofFor(input: MissingInputCase['input']) {
  if (input === 'absent')
    return decideProof({
      obligations: [],
      declaredEmptyBy: 'a board store that does not exist holds no requests',
      observations: [],
      remedy: 'create the board store',
    })
  const observation: Observation = {
    obligation: OBLIGATION,
    state: input === 'unreadable' ? 'unreadable' : 'witnessed',
  }
  return decideProof({
    obligations: [OBLIGATION],
    observations: [observation],
    remedy: 'repair the board store',
  })
}

/** What the heartbeat reports for a proof and the request rows read. */
function observationFor(kind: string, roots: number): MissingInputCase['observation'] {
  if (kind === 'unproven') return 'unknown'
  return roots > 0 ? 'requests' : 'empty'
}

test('the shared missing-input fixtures cover every input state', () => {
  expect(cases.map(({ input }) => input).sort()).toEqual([
    'absent',
    'present-empty',
    'present-nonempty',
    'unreadable',
  ])
})

for (const entry of cases) {
  test(`board missing-input fixture: ${entry.name}`, () => {
    const proof = proofFor(entry.input)
    expect(proof.kind).toBe(entry.proof)
    expect(observationFor(proof.kind, entry.roots)).toBe(entry.observation)
  })
}
