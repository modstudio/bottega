import { expect, test } from 'bun:test'
import { missingRequiredHeadings } from './workflow-required-headings.ts'

test('recognizes required headings at every Markdown heading level', () => {
  const text = ['# One', '## Two', '### Three', '#### Four', '##### Five', '###### Six'].join('\n')
  expect(missingRequiredHeadings(text, ['One', 'Two', 'Three', 'Four', 'Five', 'Six'])).toEqual([])
})

test('compares headings without case or trailing punctuation', () => {
  expect(missingRequiredHeadings('##   Overlap SEARCH:?!  ', ['Overlap search'])).toEqual([])
})

test('does not count a heading-like line inside a fenced code block', () => {
  expect(
    missingRequiredHeadings(['```markdown', '# Conformance', '```'].join('\n'), ['Conformance']),
  ).toEqual(['Conformance'])
})
