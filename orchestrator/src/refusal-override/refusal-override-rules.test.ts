import { expect, test } from 'bun:test'
import { HOOK_REFUSALS, hasGrantForm } from '../../../shared/hook-refusals.ts'
import { overrideRule } from './override-rule.ts'
import {
  defaultOverrideRule,
  PASSABLE_REFUSAL_CODES,
  type PassableRefusalCode,
  resolveOverrideActors,
} from './refusal-override-policy.ts'
import { readStoredPermissionLists } from './refusal-override-rules.ts'

const EMPTY = { allow: [], ask: [], deny: [] }
const ASK = ['session.adopt-owner-unproven', 'agent.capacity-loss', 'database.runs-in-flight']

test('the default rule set allows every passable code except the three ask codes and the hook codes with no grant form', () => {
  const denied = HOOK_REFUSALS.filter((entry) => !hasGrantForm(entry)).map((entry) => entry.code)
  expect(denied.length).toBeGreaterThan(0)
  for (const code of PASSABLE_REFUSAL_CODES) {
    const expected = denied.includes(code) ? 'deny' : ASK.includes(code) ? 'ask' : 'allow'
    expect(defaultOverrideRule(code), code).toBe(expected)
  }
  expect(PASSABLE_REFUSAL_CODES).toContain('hook.attribution-refused')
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

const rowOf = (permissions: Record<string, string[]>) => async () => ({
  owner: 'o',
  row: { body: JSON.stringify({ permissions, hooks: {}, env: {}, envKeys: [] }), revision: null },
})

test('the stored lists merge the settings row with the machine overlay', async () => {
  const stored = await readStoredPermissionLists(rowOf({ ask: [overrideRule('doc.word-limit')] }))
  expect(stored.readable).toBe(true)
  expect(stored.lists.ask).toContain(overrideRule('doc.word-limit'))
})

test('an absent settings row is readable and leaves the defaults deciding', async () => {
  const stored = await readStoredPermissionLists(async () => ({ owner: 'o', row: null }))
  expect(stored.readable).toBe(true)
  expect(stored.lists.ask).not.toContain(overrideRule('doc.word-limit'))
})

test('a settings row that throws or answers too slowly is reported unreadable', async () => {
  const failed = await readStoredPermissionLists(async () => {
    throw new Error('no record')
  })
  expect(failed.readable).toBe(false)
  expect(failed.lists.ask).not.toContain(overrideRule('doc.word-limit'))
  const slow = await readStoredPermissionLists(() => new Promise(() => undefined), 20)
  expect(slow.readable).toBe(false)
  expect(slow.lists.deny).toEqual(failed.lists.deny)
})
