import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  decideCloseFloors,
  decideFloorSatisfaction,
  type Floor,
  type FloorSatisfactionInput,
  type ValidatedEvidence,
} from './workflow-floor.ts'

const base: Floor = {
  kind: 'recorded-artifact',
  deferrable: false,
  expectedExitCode: 0,
  expectedStatus: 'done',
  requirePullRequest: false,
  operatorRuling: false,
}
const commandExit: Floor = { ...base, kind: 'command-exit' }
const attachedText = (body: string): ValidatedEvidence => ({
  artifacts: [{ artifact: { ref: 'attached-text', exists: true, attachedText: { body } } }],
})
const nonAttached: ValidatedEvidence = {
  artifacts: [{ artifact: { ref: 'probe:3', exists: true } }],
}
const passingExec: ValidatedEvidence = {
  artifacts: [
    {
      artifact: { ref: 'exec:00000000-0000-4000-8000-000000000004', exists: true },
      exec: {
        id: 4,
        recordId: '00000000-0000-4000-8000-000000000004',
        command: 'true',
        argv: ['true'],
        exitCode: 0,
        sessionMatches: true,
        sessionAdoptedCursor: false,
        createdAfterStepActivation: true,
        checkoutLocation: 'branch',
        headCommit: 'abc',
        cursorBranch: 'DEV-977-work',
        output: '',
      },
    },
  ],
}
const decide = (floors: Floor[], evidence: ValidatedEvidence) =>
  decideFloorSatisfaction({
    floors,
    evidence,
    enforcement: 'floors',
    finishing: false,
    openObligations: [],
  } satisfies FloorSatisfactionInput)

test('required sections accept an attached text carrying the heading', () => {
  expect(
    decide(
      [{ ...base, sections: ['Overlap search'] }],
      attachedText('# Overlap search\nFound the existing mechanism.'),
    ).action,
  ).toBe('allow')
})

test('required sections refuse an attached text missing every named heading', () => {
  expect(
    decide(
      [{ ...base, sections: ['Overlap search', 'Conformance'] }],
      attachedText('# Summary\nNo required headings.'),
    ),
  ).toEqual({
    action: 'refuse',
    message: `the attached text is missing required headings: Overlap search, Conformance; attach a text carrying the required headings with \`${PLATFORM_SLUG} workflow attach --cursor <cursor> --file <path>\``,
  })
})

test('required sections refuse a non-attached-text artifact', () => {
  expect(decide([{ ...base, sections: ['Conformance'] }], nonAttached)).toEqual({
    action: 'refuse',
    message: `this step requires an attached text carrying the headings: Conformance; attach a text carrying the required headings with \`${PLATFORM_SLUG} workflow attach --cursor <cursor> --file <path>\``,
  })
})

test('required sections do not refuse evidence that meets another floor', () => {
  expect(decide([commandExit, { ...base, sections: ['Conformance'] }], passingExec).action).toBe(
    'allow',
  )
})

test('step sections are carried to the recorded-artifact floor and enforced', () => {
  const floors = decideCloseFloors(
    { floor: ['recorded-artifact'], sections: ['Conformance'] },
    undefined,
  )
  expect(floors[0]?.sections).toEqual(['Conformance'])
  expect(decide(floors, attachedText('# Summary\nNo required headings.'))).toMatchObject({
    action: 'refuse',
    message: expect.stringContaining('Conformance'),
  })
})
