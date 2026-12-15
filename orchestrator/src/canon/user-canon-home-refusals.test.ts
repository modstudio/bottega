import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  homeFileChangedAfterCollectionRefusal,
  homeFileUnmarkedDiffersRefusal,
} from './user-canon-home-refusals.ts'

test('the unmarked-differs refusal renders both remedies and the changed-after-collection one its repair', () => {
  const message = homeFileUnmarkedDiffersRefusal('claude', '/h/CLAUDE.md').message
  expect(message).toContain(
    `cleared by: keep the file (file wins): ${PLATFORM_SLUG} doc canon import --user`,
  )
  expect(message).toContain(
    `cleared by: keep the store (store wins): ${PLATFORM_SLUG} doc canon hydrate --user --adopt`,
  )
  expect(homeFileChangedAfterCollectionRefusal('/h/x').message).toContain(
    'cleared by: inspect the change and run the hydrate command again',
  )
})
