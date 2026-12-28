import { expect, test } from 'bun:test'
import { taskWritingGuide, withTaskWritingGuide } from './task-writing-guide.ts'

const APPROVED = `Writing a task
Title (max 80): the outcome, in one line. No history, no detail.
Description (max 2,000), these sections in this order:
  ## Objective            what will be true when done, 1-3 sentences (required)
  ## Requirements         rules the work must satisfy
  ## Acceptance criteria  checks that pass or fail (required)
  ## Out of scope         what someone might assume is included
  ## Context              why now, who asked, links to start from
A description may also carry '## Status / where we are' once, anywhere: an epic’s short “where we are” (max 300), with detail in the hand-off (resume) document.
Longer material goes in a document, written before or with the task:
  Requirements (specs, exact text), Plan (approach, design), Research (findings, evidence)
Comment (max 1,000): one event with pointers. Decisions and progress are not documents.`

test('the guide rendered from the check definitions is the approved wording', () => {
  expect(taskWritingGuide()).toBe(APPROVED)
})

test('the refusals of one write carry the guide once, after the last broken rule', () => {
  expect(withTaskWritingGuide(['title rule', 'description rule'])).toEqual([
    'title rule',
    `description rule\n\n${APPROVED}`,
  ])
})
