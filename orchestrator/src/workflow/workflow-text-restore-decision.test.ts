import { expect, test } from 'bun:test'
import { decideStepCopy, type StepCopyFacts } from './workflow-text-restore-decision.ts'

const facts: StepCopyFacts = {
  documentId: '01990000-0000-7000-8000-000000030701',
  documentLabel: 'DEV-1/2',
  stepSlug: 'write',
  body: 'the text\n',
  link: { documentReference: 'DEV-1/2', stageRecordId: 'stage', copiedAt: 'at' },
  heldBody: null,
  stage: { stepSlugs: ['score', 'write'] },
}

const reason = (changed: Partial<StepCopyFacts>) => {
  const decision = decideStepCopy({ ...facts, ...changed })
  return decision.action === 'keep' ? decision.reason : decision.action
}

test('a released text is restored at the ordinal its stage runs the step', () => {
  expect(decideStepCopy(facts)).toEqual({ action: 'restore', stepOrdinal: 2 })
})

test('an original still held and equal only loses its copy, however the link names it', () => {
  const link = { ...facts.link!, documentReference: facts.documentId }
  expect(decideStepCopy({ ...facts, link, heldBody: facts.body, stage: null })).toEqual({
    action: 'remove',
  })
})

test('every unprovable copy is kept with its own reason', () => {
  expect(reason({ link: null })).toBe('no link from its workflow text to a document')
  expect(reason({ link: { ...facts.link!, documentReference: 'DEV-1/3' } })).toBe(
    'the link names a different document, DEV-1/3',
  )
  expect(reason({ heldBody: 'the text' })).toBe('the record holds a different text under this id')
  expect(reason({ stage: { unreadable: 'gone' } })).toBe('the stage is unreadable: gone')
  expect(reason({ stage: { stepSlugs: ['score'] } })).toBe(
    "step write is not in the stage's workflow definition",
  )
  expect(reason({ stage: { stepSlugs: ['write', 'score', 'write'] } })).toBe(
    "step write is ambiguous: the stage's workflow definition has it at 1, 3",
  )
})
