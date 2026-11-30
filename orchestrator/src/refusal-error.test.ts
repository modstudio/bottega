import { expect, test } from 'bun:test'
import { uncodedRefusal } from '../../shared/refusal.ts'
import { RefusalError } from './refusal-error.ts'

test('a refusal error carries the structured refusal it renders', () => {
  const detail = uncodedRefusal('cannot continue', { kind: 'edit', text: 'repair the declaration' })
  const error = new RefusalError(detail)

  expect(error.message).toBe('cannot continue\ncleared by: repair the declaration')
})
