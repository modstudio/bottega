import { expect, test } from 'bun:test'
import { HOOK_REFUSALS } from '../../../shared/hook-refusals.ts'
import { overrideRule } from '../../../shared/override-rule.ts'
import {
  DEFAULT_OVERRIDE_RULES,
  PASSABLE_REFUSAL_CODES,
  type PassableRefusalCode,
  resolveOverrideActors,
} from './refusal-override-policy.ts'
import { readStoredPermissionLists } from './refusal-override-rules.ts'

const EMPTY = { allow: [], ask: [], deny: [] }
const ASK = ['session.adopt-owner-unproven', 'agent.capacity-loss', 'database.runs-in-flight']

test('the default rule set allows every passable code except the three ask codes and the hook codes with no grant form', () => {
  const denied = HOOK_REFUSALS.filter((entry) => entry.subjectKind === null).map(
    (entry) => entry.code,
  )
  expect(denied.length).toBeGreaterThan(0)
  for (const code of PASSABLE_REFUSAL_CODES) {
    const expected = denied.includes(code) ? 'deny' : ASK.includes(code) ? 'ask' : 'allow'
    expect(DEFAULT_OVERRIDE_RULES[code], code).toBe(expected)
  }
  expect(PASSABLE_REFUSAL_CODES).toContain('hook.attribution-refused')
})

test('an empty rule set resolves every code to its default', () => {
  for (const code of PASSABLE_REFUSAL_CODES)
    expect(resolveOverrideActors(code, EMPTY), code).toBe(DEFAULT_OVERRIDE_RULES[code]!)
})

test('a stored rule wins over the default and deny beats ask beats allow', () => {
  const code: PassableRefusalCode = 'doc.word-limit'
  expect(resolveOverrideActors(code, { ...EMPTY, ask: [overrideRule(code)] })).toBe('ask')
  expect(
    resolveOverrideActors('database.runs-in-flight', {
      ...EMPTY,
      allow: [overrideRule('database.runs-in-flight')],
    }),
  ).toBe('allow')
  expect(
    resolveOverrideActors(code, {
      allow: [overrideRule(code)],
      ask: [overrideRule(code)],
      deny: [overrideRule(code)],
    }),
  ).toBe('deny')
  expect(resolveOverrideActors(code, { ...EMPTY, deny: [overrideRule('doc.form-missing')] })).toBe(
    'allow',
  )
})

test('the stored lists merge the settings row with the machine overlay', async () => {
  const body = JSON.stringify({
    permissions: { ask: [overrideRule('doc.word-limit')] },
    hooks: {},
    env: {},
    envKeys: [],
  })
  const lists = await readStoredPermissionLists(async () => ({
    owner: 'o',
    row: { body, revision: null },
  }))
  expect(lists.ask).toContain(overrideRule('doc.word-limit'))
})

test('an unreadable or slow settings row leaves the defaults deciding', async () => {
  const failed = await readStoredPermissionLists(async () => {
    throw new Error('no record')
  })
  expect(failed.ask).not.toContain(overrideRule('doc.word-limit'))
  const slow = await readStoredPermissionLists(() => new Promise(() => undefined), 20)
  expect(slow.deny).toEqual(failed.deny)
})
