import { expect, test } from 'bun:test'
import { requireTreeServiceCliOwner } from './tree-service-adapter.ts'

test("the CLI refuses another session's tree with its ownership remedy", () => {
  expect(() => requireTreeServiceCliOwner('owning-session', 'calling-session')).toThrow(
    'refusal: tree.service-session-owner-mismatch; cleared by: run the command from owning session owning-session',
  )
})
