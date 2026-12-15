import { expect, test } from 'bun:test'
import { answererKindFromAnsweredBy } from './question-vocabulary.ts'

test('answered_by maps to the durable answerer kind used by the backfill', () => {
  expect(answererKindFromAnsweredBy(null)).toBeNull()
  expect(answererKindFromAnsweredBy('operator via orch-session')).toBe('operator')
  expect(answererKindFromAnsweredBy('canon-eval')).toBe('eval')
  expect(answererKindFromAnsweredBy('orch-session')).toBe('agent')
  expect(answererKindFromAnsweredBy('anonymous (no session id)')).toBe('agent')
})

test('the self-declared flag is allowed for every caller but a worker', async () => {
  const { selfDeclaredFlagAllowed } = await import('./question-vocabulary.ts')
  expect(selfDeclaredFlagAllowed('worker')).toBe(false)
  expect(selfDeclaredFlagAllowed('harness')).toBe(true)
  expect(selfDeclaredFlagAllowed('operator')).toBe(true)
})

test('requireSelfDeclaredAllowed refuses a child environment only when the flag is declared', async () => {
  const { requireSelfDeclaredAllowed } = await import('./ruling-attribution.ts')
  expect(() => requireSelfDeclaredAllowed(true, { BOTTEGA_DEPTH: '1' })).toThrow(
    'question.self-declared-from-child',
  )
  expect(() => requireSelfDeclaredAllowed(false, { BOTTEGA_DEPTH: '1' })).not.toThrow()
  expect(() =>
    requireSelfDeclaredAllowed(true, { CLAUDE_CODE_SESSION_ID: 'architect' }),
  ).not.toThrow()
})

test('answerAttributions binds the override code only to a user-attributed answer', async () => {
  const { answerAttributions } = await import('./ruling-attribution.ts')
  const rows = answerAttributions(
    'allow-as-owner',
    { channel: 'cli', forOverride: 'database.runs-in-flight' },
    [{ fromOperator: true }, { fromOperator: false }],
    'architect-session',
  )
  expect(rows.map((row) => row[3])).toEqual(['database.runs-in-flight', null])
})
