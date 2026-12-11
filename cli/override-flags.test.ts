import { expect, test } from 'bun:test'
import { splitLeadingOverrideFlags } from './override-flags.ts'

test('both forms are taken up to the first other token and the rest is untouched', () => {
  expect(
    splitLeadingOverrideFlags(['--override', 'a.b', '--reason=why', 'pr', '--reason', 'kept']),
  ).toEqual({ flags: { override: 'a.b', reason: 'why' }, rest: ['pr', '--reason', 'kept'] })
})

test('no leading flag returns argv unchanged', () => {
  expect(splitLeadingOverrideFlags(['task', 'show', 'K'])).toEqual({
    flags: {},
    rest: ['task', 'show', 'K'],
  })
})

test('a repeated flag takes the last value and --ruling is read', () => {
  expect(
    splitLeadingOverrideFlags(['--reason', 'one', '--reason=two', '--ruling', 'q1', 'x']),
  ).toEqual({ flags: { reason: 'two', ruling: 'q1' }, rest: ['x'] })
})

test('a flag at the end with no value refuses with the form', () => {
  const result = splitLeadingOverrideFlags(['--override', 'a.b', '--reason'])
  expect(result).toHaveProperty('refusal')
  const text = (result as { refusal: string }).refusal
  expect(text).toContain('refusal: cli.override-flag-value-missing')
  expect(text).toContain('--override <code> --reason <why> [--ruling <question id>] <command>')
})

test('flags with no command refuse and name the form', () => {
  const result = splitLeadingOverrideFlags(['--override=a.b'])
  expect(result).toHaveProperty('refusal')
  expect(JSON.stringify(result)).toContain('cli.override-flags-without-command')
})
