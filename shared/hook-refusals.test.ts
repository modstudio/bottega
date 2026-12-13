import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from './brand.ts'
import { grantPassCommand, hookGrantCommand, PASSABLE_HOOK_REFUSALS } from './hook-refusals.ts'

test('the grant builder renders each registry remedy byte for byte', () => {
  for (const entry of PASSABLE_HOOK_REFUSALS) {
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
