import { expect, test } from 'bun:test'
import { projectRecordIdentityRefusal } from './runtime.ts'

test('missing project record identity names the project push remedy', () => {
  expect(projectRecordIdentityRefusal('example')).toContain('bottega project push')
})
