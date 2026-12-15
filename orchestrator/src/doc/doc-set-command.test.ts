import { expect, test } from 'bun:test'
import { DOC_SET_COMMAND, effectiveDocSetTitle, missingDocSetArguments } from './doc-commands.ts'

test('doc set names every missing argument in one pass', () => {
  expect(missingDocSetArguments({})).toEqual(['slug', '--scope', '--reason'])
  expect(DOC_SET_COMMAND).toContain('doc set <slug> --scope S')
  expect(DOC_SET_COMMAND).toContain('--title T --reason TEXT')
})

test('doc set requires a title only when no stored title exists', () => {
  expect(effectiveDocSetTitle(undefined, undefined)).toBeUndefined()
  expect(effectiveDocSetTitle(undefined, 'Stored title')).toBe('Stored title')
  expect(effectiveDocSetTitle('New title', 'Stored title')).toBe('New title')
})
