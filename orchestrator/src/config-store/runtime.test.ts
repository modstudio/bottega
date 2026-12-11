import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import { projectRecordIdentityRefusal } from './runtime.ts'

test('missing project record identity names the project push remedy', () => {
  expect(projectRecordIdentityRefusal('example')).toContain(`${PLATFORM_SLUG} project push`)
})
