import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  decideFloorSatisfaction,
  type Floor,
  type FloorDecision,
  type FloorKind,
  type ValidatedEvidence,
} from './workflow-floor.ts'
import { decideReviewOwedFloor } from './workflow-review-owed-decision.ts'

type EvidenceCase = {
  name: string
  decide: () => Pick<FloorDecision, 'action'>
}

type EvidenceCasesOrReason = { missing: EvidenceCase; partial: EvidenceCase } | { reason: string }

const floor = (kind: FloorKind, overrides: Partial<Floor> = {}): Floor => ({
  kind,
  deferrable: false,
  expectedExitCode: 0,
  expectedStatus: 'done',
  requirePullRequest: false,
  operatorRuling: false,
  ...overrides,
})

const decide = (
  kind: FloorKind,
  evidence: ValidatedEvidence,
  overrides: Partial<Floor> = {},
  workflowKey?: string,
): Pick<FloorDecision, 'action'> =>
  decideFloorSatisfaction({
    floors: [floor(kind, overrides)],
    evidence,
    enforcement: 'floors',
    finishing: false,
    openObligations: [],
    workflowKey,
  })

const exec = (id: number, command: string, exitCode: number) => ({
  artifact: { ref: `exec:record-${id}`, exists: true },
  exec: {
    id,
    recordId: `record-${id}`,
    command,
    argv: [command],
    exitCode,
    sessionMatches: true,
    sessionAdoptedCursor: false,
    createdAfterStepActivation: true,
    checkoutLocation: 'branch' as const,
    headCommit: 'abc',
    cursorBranch: 'DEV-3043-work',
    output: '',
  },
})

const openTask = {
  key: 'DEV-3043',
  status: 'active',
  statusCategory: 'active',
  mergedPullRequest: false,
  trackerStates: {},
}

const floorEvidenceCases = {
  ruling: {
    missing: { name: 'no ruling', decide: () => decide('ruling', {}) },
    partial: {
      name: 'an answer that is not bound to the step',
      decide: () =>
        decide('ruling', {
          ruling: {
            id: 1,
            answered: true,
            answeredByOperator: false,
            boundToCursor: true,
            boundToStep: false,
          },
        }),
    },
  },
  'command-exit': {
    missing: { name: 'no command result', decide: () => decide('command-exit', {}) },
    partial: {
      name: 'a passing command alongside a cited failed command',
      decide: () =>
        decide('command-exit', { artifacts: [exec(1, 'true', 0), exec(2, 'false', 1)] }),
    },
  },
  'recorded-artifact': {
    missing: { name: 'no artifact', decide: () => decide('recorded-artifact', {}) },
    partial: {
      name: 'an artifact whose write time cannot be established',
      decide: () =>
        decide('recorded-artifact', {
          artifacts: [
            {
              artifact: { ref: 'task:DEV-3043', exists: true, untimed: 'no update time' },
            },
          ],
        }),
    },
  },
  'class-measured': {
    missing: { name: 'no class or result', decide: () => decide('class-measured', {}) },
    partial: {
      name: 'a class without its measurement command result',
      decide: () => decide('class-measured', { className: 'floor evidence completeness' }),
    },
  },
  'tracker-transition': {
    missing: { name: 'no tracker readback', decide: () => decide('tracker-transition', {}) },
    partial: {
      name: 'the expected tracker state without its required pull request',
      decide: () =>
        decide(
          'tracker-transition',
          { task: { ...openTask, status: 'done', statusCategory: 'done' } },
          { requirePullRequest: true },
        ),
    },
  },
  'task-open-with-notes': {
    missing: {
      name: 'no task or note readback',
      decide: () => decide('task-open-with-notes', {}, {}, 'DEV-3043'),
    },
    partial: {
      name: 'an open task without its promoted note',
      decide: () => decide('task-open-with-notes', { task: openTask }, {}, 'DEV-3043'),
    },
  },
  'descendants-closed': {
    missing: {
      name: 'no epic or descendants readback',
      decide: () => decide('descendants-closed', {}),
    },
    partial: {
      name: 'a closed epic with an unfinished descendant',
      decide: () =>
        decide('descendants-closed', {
          task: { ...openTask, status: 'done', statusCategory: 'done' },
          descendants: [{ key: 'DEV-3044', status: 'active', statusCategory: 'active' }],
        }),
    },
  },
  'review-owed': {
    missing: {
      name: 'no declared lenses or declared reason for none',
      decide: () =>
        decideReviewOwedFloor({
          lenses: [],
          owed: { lenses: [] },
          change: { project: 'fixture' },
          remedy: `${PLATFORM_SLUG} review tier DEV-3043-work`,
        }),
    },
    partial: {
      name: 'only one of two owed lens results',
      decide: () =>
        decideReviewOwedFloor({
          lenses: [{ lens: 'correctness', status: 'satisfied' }],
          owed: { lenses: ['correctness', 'fidelity'] },
          change: { project: 'fixture' },
          remedy: `${PLATFORM_SLUG} review tier DEV-3043-work`,
        }),
    },
  },
  noted: {
    reason:
      'Every workflow close requires the note itself, so this floor deliberately asks for no additional evidence.',
  },
} satisfies Record<FloorKind, EvidenceCasesOrReason>

test('every floor kind refuses missing or partial evidence unless its reason states that it needs none', () => {
  for (const [kind, entry] of Object.entries(floorEvidenceCases)) {
    if ('reason' in entry) {
      expect(entry.reason.length, `${kind} must state its reason`).toBeGreaterThan(0)
      continue
    }
    for (const evidenceCase of [entry.missing, entry.partial])
      expect(evidenceCase.decide().action, `${kind}: ${evidenceCase.name}`).toBe('refuse')
  }
})
