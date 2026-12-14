import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from './brand.ts'
import registry from './hook-refusals.json' with { type: 'json' }
import { HOOK_REFUSALS, hookGrantCommand } from './hook-refusals.ts'
import { renderGrantForm, renderOverrideEntry } from './override-vocabulary.ts'

test('the grant renderer matches the registry grant form byte for byte', () => {
  for (const entry of HOOK_REFUSALS) {
    if (entry.subjectKind === null) continue
    for (const subjectId of ['plain', "/my repo/it's"]) {
      expect(
        renderGrantForm({
          bin: PLATFORM_SLUG,
          code: entry.code,
          subjectKind: entry.subjectKind,
          subjectId,
        }),
      ).toBe(hookGrantCommand(entry, subjectId, PLATFORM_SLUG))
    }
  }
})

test('the registry entry form is what the renderer spells for the remedy reason', () => {
  expect(registry.entryForm).toBe(
    renderOverrideEntry({
      bin: '{bin}',
      code: '{code}',
      reason: '<why the refusal does not apply>',
    }),
  )
})

test('no registry entry keeps a remedy copy of its own', () => {
  for (const entry of registry.entries) expect(Object.keys(entry)).not.toContain('remedy')
})
