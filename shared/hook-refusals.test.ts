import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from './brand.ts'
import { grantPassCommand, HOOK_REFUSALS, hookGrantCommand } from './hook-refusals.ts'

test('the grant builder renders each registry remedy byte for byte', () => {
  for (const entry of HOOK_REFUSALS) {
    if (entry.subjectKind === null) continue
    for (const subjectId of ['plain', "/my repo/it's"]) {
      expect(
        grantPassCommand({
          bin: PLATFORM_SLUG,
          code: entry.code,
          subjectKind: entry.subjectKind,
          subjectId,
        }),
      ).toBe(hookGrantCommand(entry, subjectId, PLATFORM_SLUG))
    }
  }
})
