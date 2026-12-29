import { describe, expect, test } from 'bun:test'
import { assertChangedDocumentShape } from './task-document-shape-check.ts'

const plan = {
  label: 'DEV-1/1',
  title: 'Plan',
  role: 'plan',
  body: 'x'.repeat(14_000),
  version: 'v1',
}

describe('a changed task document', () => {
  test('is held to the cap of the type it is given, even with its body unsent', () => {
    expect(() => assertChangedDocumentShape(plan, { role: 'research', title: 'Research' })).toThrow(
      'a research document is at most 12000 characters',
    )
  })

  test('keeps an unchanged body unjudged when its type does not change', () => {
    expect(() => assertChangedDocumentShape(plan, { role: 'plan' })).not.toThrow()
  })
})
