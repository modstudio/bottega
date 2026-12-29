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

  test('is judged on a body sent with the new type, not on the stored one', () => {
    const short = { ...plan, body: 'x'.repeat(5_000) }
    expect(() =>
      assertChangedDocumentShape(short, {
        role: 'research',
        title: 'Research',
        body: 'x'.repeat(12_001),
      }),
    ).toThrow('a research document is at most 12000 characters')
  })
})
