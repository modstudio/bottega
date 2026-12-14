import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  decideFloorSatisfaction,
  type Floor,
  type FloorSatisfactionInput,
  type ValidatedEvidence,
} from './workflow-floor.ts'

const operatorRuling: Floor = {
  kind: 'ruling',
  deferrable: false,
  expectedExitCode: 0,
  expectedStatus: 'done',
  requirePullRequest: false,
  operatorRuling: true,
}
const decide = (input: Partial<FloorSatisfactionInput>) =>
  decideFloorSatisfaction({
    floors: [operatorRuling],
    evidence: {},
    enforcement: 'floors',
    finishing: false,
    openObligations: [],
    ...input,
  })

test('next floor names the full stranded-question recovery', () => {
  const remedy = `question 6452 (record 01990000-0000-7000-8000-000000002391) is open on this cursor but carries no step, so no workflow verb can rule on it; close it with \`${PLATFORM_SLUG} question close 01990000-0000-7000-8000-000000002391 --reason <why>\`, then record the question again with \`${PLATFORM_SLUG} workflow await\``
  expect(decide({ evidence: { strandedQuestionRemedy: remedy } })).toEqual({
    action: 'refuse',
    message: `floor ruling is unmet: ${remedy}`,
  })
})

test('a stranded question and a newer user answer on another step are both named', () => {
  const remedy = 'stranded question recovery'
  const decision = decide({
    evidence: {
      strandedQuestionRemedy: remedy,
      newerUserAnswer: { id: 7578, stepSlug: 'design' },
    },
  })
  const message = decision.action === 'refuse' ? decision.message : ''
  expect(message.startsWith(`floor ruling is unmet: ${remedy}; `)).toBe(true)
  expect(message).toContain('question 7578, recorded at step design')
  expect(message).toContain(`${PLATFORM_SLUG} workflow rule --from-operator`)
  expect(message.match(/floor ruling is unmet/g)).toHaveLength(1)
})

test('a supplied ruling keeps its refusal before the stranded-question recovery', () => {
  const remedy = 'stranded question recovery'
  const decision = decide({
    evidence: {
      ruling: {
        id: 99,
        answered: true,
        answeredByOperator: false,
        boundToCursor: true,
        boundToStep: false,
      },
      strandedQuestionRemedy: remedy,
    },
  })
  expect(decision).toEqual({
    action: 'refuse',
    message: `floor ruling is unmet: the supplied ruling 99 cannot close the step; ${remedy}`,
  })
})

const states: {
  name: string
  question?: NonNullable<ValidatedEvidence['stepQuestion']>
  remedy: string
}[] = [
  { name: 'no question', remedy: `${PLATFORM_SLUG} workflow await` },
  {
    name: 'open question',
    question: { id: 12, state: 'open', answeredAt: null, replacement: null },
    remedy: '--ruling 12',
  },
  {
    name: 'closed question',
    question: { id: 12, state: 'closed', answeredAt: null, replacement: null },
    remedy: `${PLATFORM_SLUG} workflow await`,
  },
  {
    name: 'operator-answered question',
    question: {
      id: 12,
      state: 'answered-by-operator',
      answeredAt: '2026-10-20T12:00:00.001Z',
      replacement: null,
    },
    remedy: '--ruling 12',
  },
  {
    name: 'agent-answered question',
    question: {
      id: 12,
      state: 'answered-by-agent',
      answeredAt: '2026-10-20T12:00:00.001Z',
      replacement: null,
    },
    remedy: `${PLATFORM_SLUG} workflow await`,
  },
  {
    name: 'overturned question',
    question: {
      id: 12,
      state: 'overturned',
      answeredAt: '2026-10-20T12:00:00.001Z',
      replacement: 'Use this replacement exactly.',
    },
    remedy: `${PLATFORM_SLUG} workflow await`,
  },
]

for (const { name, question, remedy } of states) {
  for (const path of ['no --ruling', 'supplied invalid ruling'] as const) {
    test(`operator ruling refusal for ${name} through ${path} names the remedy`, () => {
      const evidence: ValidatedEvidence = question ? { stepQuestion: question } : {}
      if (path === 'supplied invalid ruling')
        evidence.ruling = {
          id: 99,
          answered: true,
          answeredByOperator: false,
          boundToCursor: true,
          boundToStep: false,
        }
      const decision = decide({ evidence })
      expect(decision.action).toBe('refuse')
      if (decision.action !== 'refuse') return
      expect(decision.message).toContain(remedy)
      if (question) expect(decision.message).toContain(String(question.id))
      if (question?.state === 'overturned') {
        expect(decision.message).toContain('Use this replacement exactly.')
        expect(decision.message).not.toContain('close with `--ruling')
      }
      if (question?.state === 'answered-by-operator' && path === 'supplied invalid ruling')
        expect(decision.message).toContain('supplied ruling 99 cannot close the step')
    })
  }
}

test('a stale operator answer points at a fresh await instead of the supplied ruling', () => {
  const answeredAt = '2026-10-20T12:00:00.000Z'
  const decision = decide({
    freshRulingAfter: answeredAt,
    evidence: {
      stepQuestion: { id: 12, state: 'answered-by-operator', answeredAt, replacement: null },
      ruling: {
        id: 12,
        answered: true,
        answeredByOperator: true,
        boundToCursor: true,
        boundToStep: true,
        answeredAt,
      },
    },
  })
  expect(decision.action).toBe('refuse')
  if (decision.action !== 'refuse') return
  expect(decision.message).toContain(`${PLATFORM_SLUG} workflow await`)
  expect(decision.message).not.toContain('close with `--ruling')
})
