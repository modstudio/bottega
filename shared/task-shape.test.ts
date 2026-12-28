import { expect, test } from 'bun:test'
import {
  conformingTaskDescription,
  conformingTaskTitle,
  TASK_DESCRIPTION_MAX,
  STATUS_SECTION_MAX,
  taskDescriptionRule,
  taskShapeViolations,
  taskTitleRule,
} from './task-shape.ts'

const body = '## Objective\n\nWhat.\n\n## Acceptance criteria\n\n- [ ] Done.'

test('a title is one line of at most 80 characters', () => {
  expect(taskTitleRule('x'.repeat(80))).toBeNull()
  expect(taskTitleRule('x'.repeat(81))).toContain('at most 80')
  expect(taskTitleRule('a\nb')).toContain('one line')
  expect(taskTitleRule('  ')).toContain('empty')
})

test('a description takes the two required sections and the optional two in order', () => {
  expect(taskDescriptionRule(body)).toBeNull()
  expect(taskDescriptionRule(`${body}\n\n## Out of scope\n\nA.\n\n## Context\n\nB.`)).toBeNull()
  expect(taskDescriptionRule(undefined)).toContain("requires a '## Objective'")
  expect(taskDescriptionRule('## Objective\n\nWhat.')).toContain("'## Acceptance criteria'")
  expect(taskDescriptionRule(`${body}\n\n## Notes\n\nA.`)).toContain("found '## Notes'")
  expect(taskDescriptionRule(`${body}\n\n## Context\n\nB.\n\n## Out of scope\n\nA.`)).toContain(
    'in this order',
  )
  expect(taskDescriptionRule(`${body}\n\n## Objective\n\nAgain.`)).toContain('once each')
  expect(taskDescriptionRule('## Objective\n\n## Acceptance criteria\n\n- a')).toContain(
    'must not be empty',
  )
  expect(taskDescriptionRule(`${body}\n\n${'x'.repeat(TASK_DESCRIPTION_MAX)}`)).toContain(
    'at most 2000',
  )
  expect(taskDescriptionRule(`${body}\n\n\`\`\`\n## Not a section\n\`\`\``)).toBeNull()
})

test('section names match in any letter case and Requirements is optional', () => {
  const starship =
    '## OBJECTIVE\n\nA.\n\n## Requirements\n\nB.\n\n## Acceptance Criteria\n\n- [ ] C.\n\n## Out of Scope\n\nD.'
  expect(taskDescriptionRule(starship)).toBeNull()
  expect(taskDescriptionRule(`${body}\n\n## Requirements\n\nLate.`)).toContain('in this order')
  expect(taskDescriptionRule(`${body}\n\n## objective\n\nAgain.`)).toContain('once each')
})

test('an epic status may appear once anywhere and holds at most 300 characters', () => {
  const status = '## Status / where we are\n\nSee the hand-off.'
  expect(taskDescriptionRule(`${status}\n\n${body}`)).toBeNull()
  expect(
    taskDescriptionRule(
      `## Objective\n\nWhat.\n\n${status}\n\n## Acceptance criteria\n\n- [ ] Done.`,
    ),
  ).toBeNull()
  expect(taskDescriptionRule(`${body}\n\n${status}`)).toBeNull()
  expect(
    taskDescriptionRule(`${status}\n\n${body}\n\n## STATUS / WHERE WE ARE\n\nAgain.`),
  ).toContain('at most once')
  expect(
    taskDescriptionRule(
      `${body}\n\n## Status / where we are\n\n${'x'.repeat(STATUS_SECTION_MAX)}`,
    ),
  ).toBeNull()
  const tooLong = taskDescriptionRule(
    `${body}\n\n## Status / where we are\n\n${'x'.repeat(STATUS_SECTION_MAX + 1)}`,
  )
  expect(tooLong).toContain('at most 300')
  expect(tooLong).toContain('hand-off (resume) document')
  expect(taskDescriptionRule(`${body}\n\n${status}\n\n## Notes\n\nA.`)).toContain(
    "found '## Notes'",
  )
})

test('only a touched field is judged', () => {
  expect(taskShapeViolations({})).toEqual([])
  expect(taskShapeViolations({ title: 'ok' })).toEqual([])
  expect(taskShapeViolations({ body: null }).map((found) => found.code)).toEqual([
    'task.description-shape',
  ])
})

test('generated text conforms whatever it quotes', () => {
  const lines = Array.from({ length: 60 }, (_, index) => `Sighting ${index}: ${'y'.repeat(80)}`)
  const generated = conformingTaskDescription({
    objective: `## Heading\n\`\`\`\n<!--\nsetext\n---\n${'z'.repeat(4000)}`,
    criteria: 'It works.',
    context: { lead: 'From a note.', lines, omitted: (count) => `(${count} more on the note)` },
  })
  expect(taskDescriptionRule(generated)).toBeNull()
  expect(generated).toContain('more on the note)')
  expect(taskTitleRule(conformingTaskTitle(`a\n${'b'.repeat(200)}`))).toBeNull()
})

test('a generated description states that a blank required section had no text', () => {
  const generated = conformingTaskDescription({ objective: '  \n ', criteria: ' ' })
  expect(taskDescriptionRule(generated)).toBeNull()
  expect(generated).toContain('(none stated)')
})
