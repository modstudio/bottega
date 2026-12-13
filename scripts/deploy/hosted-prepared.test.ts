import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PLATFORM_SLUG } from '../../shared/brand.ts'

test('prepared hosted deploy launches no candidate process that opens the local store', () => {
  const lines = readFileSync(join(import.meta.dir, 'hosted'), 'utf8').split('\n')
  const markedPathActive = [true]
  let storeOpeningLaunches = 0
  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed.startsWith('if ')) {
      markedPathActive.push(
        markedPathActive.at(-1) !== false && !trimmed.includes('"$deploy_prepared" != "1"'),
      )
      continue
    }
    if (trimmed === 'fi') {
      markedPathActive.pop()
      continue
    }
    if (
      markedPathActive.at(-1) !== false &&
      (line.includes('scripts/read-hosted-migrate-url.ts') ||
        line.includes(`"$PROJECT_ROOT/bin/${PLATFORM_SLUG}" record migrate`))
    ) {
      storeOpeningLaunches += 1
    }
  }
  expect(storeOpeningLaunches).toBe(0)
})
