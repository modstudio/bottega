import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from './brand.ts'
import registry from './hook-refusals.json' with { type: 'json' }
import { HOOK_REFUSALS, hookGrantCommand } from './hook-refusals.ts'
import { renderGrantForm, shellWord } from './override-vocabulary.ts'

test('the registry grant form the Python hooks fill is what the renderer spells, byte for byte', () => {
  for (const entry of HOOK_REFUSALS) {
    if (entry.subjectKind === null) continue
    for (const subjectId of ['plain', "/my repo/it's"]) {
      const filled = registry.grantForm
        .replaceAll('{bin}', PLATFORM_SLUG)
        .replaceAll('{code}', entry.code)
        .replaceAll('{kind}', entry.subjectKind)
        .replaceAll('{id}', shellWord(subjectId))
      const rendered = renderGrantForm({
        bin: PLATFORM_SLUG,
        code: entry.code,
        subjectKind: entry.subjectKind,
        subjectId,
      })
      expect(filled).toBe(rendered)
      expect(hookGrantCommand(entry, subjectId, PLATFORM_SLUG)).toBe(rendered)
    }
  }
})
