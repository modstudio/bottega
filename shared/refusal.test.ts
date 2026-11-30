import { describe, expect, test } from 'bun:test'
import { PLATFORM_SLUG } from './brand.ts'
import { refusal, renderRefusal, uncodedRefusal } from './refusal.ts'

describe('refusal rendering', () => {
  test('keeps a condition without a remedy byte-identical', () => {
    expect(renderRefusal(uncodedRefusal('the condition'))).toBe('the condition')
  })

  test('renders command remedies as argv', () => {
    expect(
      renderRefusal(
        uncodedRefusal('the condition', {
          kind: 'command',
          argv: [PLATFORM_SLUG, 'repair'],
        }),
      ),
    ).toBe(`the condition\ncleared by: ${PLATFORM_SLUG} repair`)
  })

  test('renders edit remedies without interpreting their text', () => {
    expect(
      renderRefusal(uncodedRefusal('the condition', { kind: 'edit', text: 'change the setting' })),
    ).toBe('the condition\ncleared by: change the setting')
  })

  test('renders several remedies on separate cleared-by lines', () => {
    expect(
      renderRefusal(
        uncodedRefusal('the condition', [
          { kind: 'edit', text: 'change the setting' },
          { kind: 'command', argv: [PLATFORM_SLUG, 'repair'] },
        ]),
      ),
    ).toBe(`the condition\ncleared by: change the setting\ncleared by: ${PLATFORM_SLUG} repair`)
  })

  test('includes a stable code in the value and between the condition and remedies', () => {
    const value = uncodedRefusal('module.stable-code', 'the condition', {
      kind: 'edit',
      text: 'change the setting',
    })

    expect(value.code).toBe('module.stable-code')
    expect(renderRefusal(value)).toBe(
      'the condition\nrefusal: module.stable-code\ncleared by: change the setting',
    )
  })
})
