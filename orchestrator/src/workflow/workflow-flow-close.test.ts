import { expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { cursorStepBody, cursorStepOutcomes } from './workflow-flow-close.ts'
import { parseWorkflowTree } from './workflow-tree.ts'
import { collectWorkflowTree } from './workflow-tree-files.ts'

const merged = [{ slug: 'merge-pr', n: 1, at: '2027-01-01', note: 'Merged.' }]

test.each([
  ['flow', [], undefined],
  ['legacy', undefined, []],
  ['merged', merged, []],
  ['unmerged', [], merged],
] as const)('renders %s only for its readers', (marker, visible, hidden) => {
  const body = `Common.\n\n<!-- ${marker} -->\nSelected.\n<!-- end -->`
  expect(cursorStepBody(body, visible)).toBe('Common.\n\nSelected.')
  expect(cursorStepBody(body, hidden)).toBe('Common.')
})

test.each([
  ['before a merge', [], ['done', 'recorded']],
  ['after a merge', merged, ['done', 'partial']],
] as const)('offers only the closing outcomes that %s allows', (_when, closed, outcomes) => {
  const step = { slug: 'close-task', outcomes: ['done', 'partial', 'recorded'] }
  expect(cursorStepOutcomes(step, true, [...closed])).toEqual([...outcomes])
})

test('renders plain text and two separated blocks', () => {
  expect(cursorStepBody('Plain body.', [])).toBe('Plain body.')
  expect(
    cursorStepBody(
      '<!-- flow -->\nFirst.\n<!-- end -->\n\nMiddle.\n\n<!-- unmerged -->\nLast.\n<!-- end -->',
      [],
    ),
  ).toBe('First.\n\nMiddle.\n\nLast.')
})

test('tracked step text serves guidance for the cursor that reads it', () => {
  const root = fileURLToPath(new URL('../../..', import.meta.url))
  const { steps } = parseWorkflowTree(collectWorkflowTree(root))
  for (const step of steps) {
    const legacy = cursorStepBody(step.body, undefined).replace(
      "operate's `production` mode",
      'the production mode',
    )
    const legacyOutcomes = cursorStepOutcomes(step, false) ?? []
    expect(legacy).not.toContain('<!--')
    for (const outcome of (step.outcomes ?? []).filter(
      (value) => !legacyOutcomes.includes(value),
    )) {
      expect(legacy).not.toContain(`\`${outcome}\``)
    }
    for (const flow of [[], merged]) {
      const body = cursorStepBody(step.body, flow)
      expect(body).not.toContain('<!--')
      expect(body).not.toMatch(
        /workflow (?:compose|handoff)|\bcompos(?:e|ing) `[\w-]+`|\bhand (?:the |it ).* to `[\w-]+`/i,
      )
    }
  }
})
