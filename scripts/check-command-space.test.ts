import { expect, test } from 'bun:test'
import { commandSpaceViolations } from './check-command-space.ts'

const facts = {
  paths: ['group', 'group moved', 'group legacy'],
  moved: ['group moved'],
  ownSpaceOptions: ['group legacy'],
  baseline: ['group legacy'],
  previousBaseline: ['group legacy', 'group removed'],
}

test('the command-space guard accepts declared leaves and a shrinking baseline', () => {
  expect(commandSpaceViolations(facts)).toEqual([])
})

test('the command-space guard refuses a planted undeclared leaf', () => {
  expect(commandSpaceViolations({ ...facts, paths: [...facts.paths, 'group planted'] })).toEqual([
    'group planted needs a command space declaration',
  ])
})

test('the command-space guard refuses an owned --space option on a moved command', () => {
  expect(commandSpaceViolations({ ...facts, ownSpaceOptions: ['group moved'] })).toEqual([
    'group moved declares its own --space option',
  ])
})

test('the command-space guard refuses a moved leaf still in the baseline', () => {
  expect(
    commandSpaceViolations({
      ...facts,
      moved: [...facts.moved, 'group legacy'],
      ownSpaceOptions: [],
    }),
  ).toEqual(['group legacy has moved and must leave the baseline'])
})

test('the command-space guard refuses a baseline entry that becomes a parent', () => {
  expect(
    commandSpaceViolations({
      ...facts,
      paths: [...facts.paths, 'group legacy child'],
      moved: [...facts.moved, 'group legacy child'],
    }),
  ).toEqual(['group legacy is no longer a leaf and must leave the baseline'])
})

test('the command-space guard refuses an addition to the baseline', () => {
  expect(commandSpaceViolations({ ...facts, previousBaseline: [] })).toEqual([
    'group legacy cannot be added to the command space baseline',
  ])
})
