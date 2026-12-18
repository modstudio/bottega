import { expect, test } from 'bun:test'
import { PLATFORM_SLUG } from '../../../shared/brand.ts'
import {
  requireTreeServiceCliOwner,
  treeServiceUnregisteredProjectError,
} from './tree-service-adapter.ts'

test("the CLI refuses another session's tree with its ownership remedy", () => {
  expect(() => requireTreeServiceCliOwner('owning-session', 'calling-session')).toThrow(
    'refusal: tree.service-session-owner-mismatch; cleared by: run the command from owning session owning-session',
  )
})

test('listing projects clears the unregistered service project refusal', () => {
  expect(treeServiceUnregisteredProjectError('missing').message).toContain(
    `refusal: tree.service-project-unregistered; cleared by: ${PLATFORM_SLUG} project list`,
  )
})
