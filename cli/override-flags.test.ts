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

test('--ruling is read beside the other flags', () => {
  expect(splitLeadingOverrideFlags(['--reason=two', '--ruling', 'q1', 'x'])).toEqual({
    flags: { reason: 'two', ruling: 'q1' },
    rest: ['x'],
  })
})

test('a flag at the end with no value refuses with the form', () => {
  const result = splitLeadingOverrideFlags(['--override', 'a.b', '--reason'])
  expect(result).toHaveProperty('refusal')
  const text = (result as { refusal: string }).refusal
  expect(text).toContain('refusal: cli.override-flag-value-missing')
  expect(text).toContain(
    '--override <code> --reason <why> [--ruling <question id>] [--disposition <false-positive|disproportionate>] <command>',
  )
})

test('flags with no command refuse and name the form', () => {
  const result = splitLeadingOverrideFlags(['--override=a.b'])
  expect(result).toHaveProperty('refusal')
  expect(JSON.stringify(result)).toContain('cli.override-flags-without-command')
})

test('a repeated leading flag refuses in both forms', () => {
  for (const argv of [
    ['--reason', 'a', '--reason', 'b', 'pr'],
    ['--reason=a', '--reason', 'b', 'pr'],
    ['--reason', 'a', '--reason=b', 'pr'],
  ]) {
    const result = splitLeadingOverrideFlags(argv)
    expect(JSON.stringify(result)).toContain('cli.override-flag-repeated')
  }
})

test('--disposition is read in both forms beside the other flags', () => {
  expect(
    splitLeadingOverrideFlags(['--disposition', 'false-positive', '--reason=x', 'pr']),
  ).toEqual({
    flags: { disposition: 'false-positive', reason: 'x' },
    rest: ['pr'],
  })
  expect(splitLeadingOverrideFlags(['--disposition=disproportionate', 'pr'])).toEqual({
    flags: { disposition: 'disproportionate' },
    rest: ['pr'],
  })
})

test('an unknown disposition refuses in both forms, naming the three values', () => {
  for (const argv of [
    ['--disposition', 'nonsense', 'pr'],
    ['--disposition=nonsense', 'pr'],
  ]) {
    const text = (splitLeadingOverrideFlags(argv) as { refusal: string }).refusal
    expect(text).toContain('cli.override-disposition-unknown')
    expect(text).toContain('false-positive, disproportionate, accepted')
  }
})

test('a repeated disposition refuses and the working form names the flag', () => {
  expect(
    JSON.stringify(
      splitLeadingOverrideFlags(['--disposition=accepted', '--disposition', 'accepted', 'pr']),
    ),
  ).toContain('cli.override-flag-repeated')
  const text = (splitLeadingOverrideFlags(['--override', 'a.b', '--reason']) as { refusal: string })
    .refusal
  expect(text).toContain('[--disposition <false-positive|disproportionate>]')
})
